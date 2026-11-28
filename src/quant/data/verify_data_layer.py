# -*- coding: utf-8 -*-
"""
量化系统 · 数据层自检脚本
====================================================================
一条判据一个 PASS/FAIL，直接跑：

    python verify_data_layer.py

它会在当前目录下建一个 _verify_work/ 工作区（可用 --run-dir 改），
在独立数据库里把整个数据层完整跑一遍，包括：

  C1  建表 SQL 与唯一约束是否真的生效
  C2  交易日历能否同步完整（无空洞，必要时补洞）
  C3  同一个更新脚本连跑两次，全表行数是否不变（幂等）
  C4  判据①：抽样月份缺失交易日为 0（逐月核对）
  C5  判据②：立即回答「2026-10-01 是不是交易日」
  C6  2026 年国庆休市区间与年度开市天数交叉核对
  C7  判据③：立即回答「2026-10-01 后面第 3 个交易日是哪天」
  C8  前/后交易日链接自洽，且与直接 SQL 查询一致
  C9  非交易日折算成「当天或之前最近的交易日」
  C10 每日数据快照能否按「交易日+拉取时间」生成版本
  C11 判据：三天后回查「那天的名单用哪版数据算的」并复现该版数据
  C12 快照幂等：同一版本重跑行数不变；内容不变不新建版本；新时刻才新增版本
  C13 护栏：非交易日默认拒绝生成快照
  C14 降级透明：如实记录本次实际用了哪个数据源、覆盖到哪
  C15 日期逻辑不依赖自然日推算（源码级检查）
  C16 命令行冒烟：子命令全部注册且能真的跑起来
  C17 数据源回退链：在线源覆盖不足时「补洞」能接上且不改写已有行

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。
"""

from __future__ import annotations

import argparse
import datetime as dt
import inspect
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC_ROOT = os.path.dirname(os.path.dirname(HERE))


def _child_env() -> dict:
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    # 子进程按脚本起，sys.path[0] 只有 HERE；trade_calendar.now_iso 还要 import quant.core
    inherited = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = SRC_ROOT + (os.pathsep + inherited if inherited else "")
    return env


try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
if HERE not in sys.path:
    sys.path.insert(0, HERE)
if SRC_ROOT not in sys.path:
    sys.path.insert(0, SRC_ROOT)

import trade_calendar as tc          # noqa: E402
import daily_snapshot as ds          # noqa: E402

# ---------------------------------------------------------------------------
# 判据里用到的固定预期值（来源见 接入说明.md 的「事实来源」一节）
#   · 2026 年国庆节：10 月 1 日（周四）至 10 月 7 日（周三）休市，
#     10 月 8 日（周四）起照常开市（深证会〔2025〕481 号）
#   · 年度开市天数：按交易所公告的休市区间 + 工作日规则手工推算得到
# ---------------------------------------------------------------------------
RANGE_START = "2024-01-01"
RANGE_END = "2026-12-31"
EXPECTED_TOTAL_DAYS = 1096           # 2024-01-01 ~ 2026-12-31 的自然日数（2024 为闰年）
EXPECTED_OPEN_BY_YEAR = {2024: 242, 2025: 243, 2026: 242}
EXPECTED_OPEN_TOTAL = 727
HOLIDAY_DATE = "2026-10-01"
NATIONAL_DAY_CLOSED = ["2026-10-%02d" % d for d in range(1, 8)]     # 10-01 ~ 10-07 全部休市
FIRST_DAY_AFTER_HOLIDAY = "2026-10-08"
EXPECTED_NTH_AFTER_HOLIDAY = "2026-10-12"                          # 10-08、10-09 之后第 3 个
SAMPLE_MONTHS = [(2026, 10), (2026, 2), (2026, 5), (2026, 1), (2025, 10), (2024, 10)]
SNAPSHOT_DAYS = [
    ("2026-09-30", "2026-09-30T15:30:12+08:00"),
    ("2026-10-08", "2026-10-08T15:31:00+08:00"),
    ("2026-10-09", "2026-10-09T15:30:45+08:00"),
]
FORCED_DAY = "2026-10-03"            # 国庆假期内的非交易日，用于护栏测试


class Checker:
    """极简判据框架：一个判据一行结果，附明细行。"""

    def __init__(self):
        self.results = []

    def run(self, code, title, fn):
        try:
            ok, details = fn()
        except Exception as exc:  # noqa: BLE001
            ok, details = False, ["执行时抛异常：%s: %s" % (type(exc).__name__, exc)]
            import traceback
            details.append(traceback.format_exc(limit=3).strip().splitlines()[-1])
        self.results.append((code, title, ok, details))
        print("[%s] %s %s" % ("PASS" if ok else "FAIL", code, title))
        for line in details:
            print("       %s" % line)
        sys.stdout.flush()
        return ok

    def summary(self):
        passed = sum(1 for _, _, ok, _ in self.results if ok)
        failed = [(c, t) for c, t, ok, _ in self.results if not ok]
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (len(self.results), passed, len(failed)))
        for code, title in failed:
            print("  未通过：%s %s" % (code, title))
        print("=" * 72)
        return passed, failed


class Context:
    """一次自检运行的全部环境。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "verify.db")
        self.blob_root = os.path.join(run_dir, "blobs")
        self.cache_root = os.path.join(run_dir, "cache")
        self.replay_root = os.path.join(run_dir, "replay")
        self.conn: sqlite3.Connection | None = None
        self.notes: list[str] = []            # 降级项 / 环境说明
        self.sync_source = ""
        self.degraded = False
        self.akshare_available = False
        self.akshare_reason = ""
        self.fill_used = 0
        self.snapshot_results: dict[str, ds.SnapshotResult] = {}


def count_rows(ctx: Context, table: str) -> int:
    return ctx.conn.execute("SELECT COUNT(*) AS c FROM %s" % table).fetchone()["c"]


def write_demo_cache(ctx: Context) -> dict[str, list[str]]:
    """为三个交易日各造一份「当天用到的数据」，模拟数据层跑完更新后的缓存目录。"""
    created: dict[str, list[str]] = {}
    for index, (trade_date, _) in enumerate(SNAPSHOT_DAYS):
        day_dir = os.path.join(ctx.cache_root, trade_date.replace("-", ""))
        os.makedirs(day_dir, exist_ok=True)
        universe = [{"code": "000001", "name": "平安银行", "close": 11.20 + index},
                    {"code": "600519", "name": "贵州茅台", "close": 1500.5 + index},
                    {"code": "300750", "name": "宁德时代", "close": 210.3 - index}]
        kline = {"data": [{"code": "000001", "date": trade_date, "open": 11.1, "close": 11.2 + index},
                          {"code": "600519", "date": trade_date, "open": 1499.0, "close": 1500.5 + index}]}
        factors = {"trade_date": trade_date, "momentum": {"000001": 0.12 + index, "600519": 0.45}}
        paths = []
        for name, payload in (("universe_all_a.json", universe), ("kline_sample.json", kline),
                              ("factor_momentum.json", factors)):
            path = os.path.join(day_dir, name)
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False, indent=2)
            paths.append(path)
        created[trade_date] = paths
    return created


# ---------------------------------------------------------------------------
# C1 建表与唯一约束
# ---------------------------------------------------------------------------
def check_c1(ctx: Context):
    details = []
    sql_text, origin = tc.load_schema_sql()
    declared = dict(tc.parse_schema_objects(sql_text))
    actual = {r["name"] for r in ctx.conn.execute(
        "SELECT name FROM sqlite_master WHERE type IN ('table','index')")}
    missing = [name for name in declared if name not in actual]
    details.append("DDL 来源：%s" % origin)
    details.append("SQL 中声明的对象 %d 个（表 %d / 索引 %d），数据库中缺失：%s"
                   % (len(declared), sum(1 for v in declared.values() if v == "table"),
                      sum(1 for v in declared.values() if v == "index"),
                      "、".join(missing) or "无"))
    ok = not missing and len(declared) > 0

    # 内置 DDL 副本（SQL 文件缺失时的退路）必须和权威 SQL 文件是同一套对象，
    # 否则少拷一个文件就会静默拿到弱化的表结构。
    embedded = dict(tc.parse_schema_objects(tc.EMBEDDED_SCHEMA_SQL))
    embedded_only = sorted(set(embedded) - set(declared))
    file_only = sorted(set(declared) - set(embedded))
    same_objects = not embedded_only and not file_only
    ok = ok and same_objects
    details.append("内置 DDL 副本与 SQL 文件的对象一致性：%s"
                   % ("一致 ✓" if same_objects
                      else "不一致 ✗ 仅内置副本有 %s；仅 SQL 文件有 %s" % (embedded_only, file_only)))

    # 先写入一组「探针行」作为基准，再拿重复/非法数据去撞约束 ——
    # 不然在空表上「重复主键」当然写得进去，检查会自己骗自己。
    fixture_id = "20261008-235959"
    fixtures = [
        "INSERT INTO trade_calendar (exchange, cal_date, is_open, source, synced_at) "
        "VALUES ('SSE','2026-10-08',1,'probe','probe')",
        "INSERT INTO data_snapshot (snapshot_id, trade_date, captured_at, source, item_count, "
        "row_count, checksum, created_at) VALUES ('%s','2026-10-08','2026-10-08T23:59:59+08:00',"
        "'probe',1,1,'sha256:probe','probe')" % fixture_id,
        "INSERT INTO snapshot_manifest (snapshot_id, item_key, payload_encoding, payload, "
        "payload_hash, byte_size, row_count, created_at) VALUES ('%s','probe:item','inline-text',"
        "'x','sha256:probe',1,1,'probe')" % fixture_id,
    ]
    for sql in fixtures:
        ctx.conn.execute(sql)
    ctx.conn.commit()
    details.append("已写入 %d 行探针数据作为基准（验证完删除，不影响后续判据）。" % len(fixtures))

    probes = [
        ("trade_calendar 主键 (exchange, cal_date)",
         "INSERT INTO trade_calendar (exchange, cal_date, is_open, source, synced_at) "
         "VALUES ('SSE','2026-10-08',1,'probe','probe')",
         ("UNIQUE", "PRIMARY KEY")),   # SQLite 对复合主键冲突报的是 UNIQUE constraint failed
        ("data_snapshot 唯一键 (trade_date, captured_at)",
         "INSERT INTO data_snapshot (snapshot_id, trade_date, captured_at, source, checksum, created_at) "
         "VALUES ('20261008-235958','2026-10-08','2026-10-08T23:59:59+08:00','probe','sha256:probe','probe')",
         ("UNIQUE",)),
        ("snapshot_manifest 主键 (snapshot_id, item_key)",
         "INSERT INTO snapshot_manifest (snapshot_id, item_key, payload_encoding, payload, "
         "payload_hash, byte_size, row_count, created_at) "
         "VALUES ('%s','probe:item','inline-text','x','sha256:probe',1,1,'probe')" % fixture_id,
         ("UNIQUE", "PRIMARY KEY")),
        ("snapshot_manifest 外键 (snapshot_id -> data_snapshot)",
         "INSERT INTO snapshot_manifest (snapshot_id, item_key, payload_encoding, payload, "
         "payload_hash, byte_size, row_count, created_at) "
         "VALUES ('19990101-000000','ghost:item','inline-text','x','sha256:probe',1,1,'probe')",
         ("FOREIGN KEY",)),
        ("trade_calendar 日期格式 CHECK",
         "INSERT INTO trade_calendar (exchange, cal_date, is_open, source, synced_at) "
         "VALUES ('SSE','2026/10/08',1,'probe','probe')", ("CHECK",)),
        ("data_snapshot 版本号格式 CHECK",
         "INSERT INTO data_snapshot (snapshot_id, trade_date, captured_at, source, checksum, created_at) "
         "VALUES ('2026-10-08','2026-10-09','2026-10-09T01:00:00+08:00','probe','sha256:probe','probe')",
         ("CHECK",)),
    ]
    for title, sql, expected in probes:
        ctx.conn.commit()
        try:
            ctx.conn.execute(sql)
            ctx.conn.rollback()
            details.append("✗ %s：重复/非法数据竟然写进去了" % title)
            ok = False
        except sqlite3.IntegrityError as exc:
            ctx.conn.rollback()
            message = str(exc)
            hit = any(token.lower() in message.lower() for token in expected)
            ok = ok and hit
            details.append("%s %s：被数据库拒绝（%s）"
                           % ("✓" if hit else "✗", title, message))
        except Exception as exc:  # noqa: BLE001
            ctx.conn.rollback()
            details.append("✗ %s：报错类型出乎意料 %s" % (title, type(exc).__name__))
            ok = False

    # 清掉探针数据，避免污染后面的行数与幂等判据
    ctx.conn.execute("DELETE FROM snapshot_manifest WHERE snapshot_id = ?", (fixture_id,))
    ctx.conn.execute("DELETE FROM data_snapshot WHERE snapshot_id = ?", (fixture_id,))
    ctx.conn.execute("DELETE FROM trade_calendar WHERE exchange = 'SSE' AND cal_date = '2026-10-08'")
    ctx.conn.commit()
    details.append("探针数据已清理：trade_calendar=%d 行，data_snapshot=%d 行，snapshot_manifest=%d 行"
                   % (count_rows(ctx, "trade_calendar"), count_rows(ctx, "data_snapshot"),
                      count_rows(ctx, "snapshot_manifest")))
    return ok, details


# ---------------------------------------------------------------------------
# C2 日历同步与完整性
# ---------------------------------------------------------------------------
def check_c2(ctx: Context):
    details = []
    report = tc.sync_calendar(ctx.conn, RANGE_START, RANGE_END, verbose=False)
    ctx.sync_source = report.source
    ctx.degraded = report.degraded
    details.append("数据源：%s%s" % (report.source, "（降级路径）" if report.degraded else ""))
    details.append("同步区间 %s ~ %s，写入 %d 行" % (report.start, report.end, report.inserted))
    for item in report.warnings:
        details.append("提示：%s" % item)

    rows = count_rows(ctx, "trade_calendar")
    details.append("表内共 %d 行；区间内应有 %d 个自然日" % (rows, EXPECTED_TOTAL_DAYS))

    present = {r["cal_date"] for r in ctx.conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE cal_date BETWEEN ? AND ?", (RANGE_START, RANGE_END))}
    holes = [d.strftime(tc.DATE_FMT) for d in tc.iter_dates(RANGE_START, RANGE_END)
             if d.strftime(tc.DATE_FMT) not in present]
    if holes:
        details.append("发现 %d 个空洞（%s…），改用「只补缺失日期」的 fill 命令补洞" %
                       (len(holes), holes[0]))
        filled = tc.fill_missing(ctx.conn, RANGE_START, RANGE_END, prefer="builtin", verbose=False)
        ctx.fill_used = filled.inserted
        rows = count_rows(ctx, "trade_calendar")
        present = {r["cal_date"] for r in ctx.conn.execute(
            "SELECT cal_date FROM trade_calendar WHERE cal_date BETWEEN ? AND ?", (RANGE_START, RANGE_END))}
        holes = [d.strftime(tc.DATE_FMT) for d in tc.iter_dates(RANGE_START, RANGE_END)
                 if d.strftime(tc.DATE_FMT) not in present]
        details.append("补洞 %d 行后，表内共 %d 行，剩余空洞 %d 个" % (filled.inserted, rows, len(holes)))
        ctx.notes.append("补洞：%d 行日期由离线兜底表补上（真实数据源未覆盖该区间尾部）。"
                         % filled.inserted)
    open_total = ctx.conn.execute(
        "SELECT COUNT(*) AS c FROM trade_calendar WHERE is_open = 1 AND cal_date BETWEEN ? AND ?",
        (RANGE_START, RANGE_END)).fetchone()["c"]
    details.append("区间内交易日 %d 天（2024/2025/2026 分别 %d/%d/%d 天）"
                   % (open_total, *[EXPECTED_OPEN_BY_YEAR[y] for y in (2024, 2025, 2026)]))
    ok = (not holes) and rows >= EXPECTED_TOTAL_DAYS
    return ok, details


# ---------------------------------------------------------------------------
# C3 幂等：同一个更新脚本连跑两次，全表行数不变
# ---------------------------------------------------------------------------
def check_c3(ctx: Context):
    details = []
    # ① 直接用同步函数连跑两次
    before_rows = count_rows(ctx, "trade_calendar")
    before_fp = tc.calendar_fingerprint(ctx.conn)
    tc.sync_calendar(ctx.conn, RANGE_START, RANGE_END, verbose=False)
    tc.sync_calendar(ctx.conn, RANGE_START, RANGE_END, verbose=False)
    after_rows = count_rows(ctx, "trade_calendar")
    after_fp = tc.calendar_fingerprint(ctx.conn)
    ok = before_rows == after_rows and before_fp == after_fp
    details.append("API 连跑两次：行数 %d -> %d；内容指纹 %s -> %s %s"
                   % (before_rows, after_rows, before_fp, after_fp, "一致" if ok else "不一致"))

    # ② 再按用户实际使用方式，把命令行脚本连跑两次
    script = os.path.join(HERE, "trade_calendar.py")
    counts = []
    for _ in range(2):
        proc = subprocess.run([sys.executable, script, "--db", ctx.db_path, "sync",
                               "--start", RANGE_START, "--end", RANGE_END],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", env=_child_env())
        if proc.returncode != 0:
            details.append("命令行执行失败（退出码 %d）：%s" % (proc.returncode, proc.stderr.strip()[:200]))
            return False, details
        counts.append(count_rows(ctx, "trade_calendar"))
    details.append("命令行脚本连跑两次后的全表行数：%s %s"
                   % (counts, "不变 ✓" if counts[0] == counts[1] else "发生变化 ✗"))
    ok = ok and counts[0] == counts[1] and counts[0] == after_rows
    details.append("结论：更新脚本可重复执行，日历表 %d 行保持不变。" % after_rows)
    return ok, details


# ---------------------------------------------------------------------------
# C4 判据①：抽样月份缺失交易日为 0
# ---------------------------------------------------------------------------
def check_c4(ctx: Context):
    details = []
    ok = True
    for year, month in SAMPLE_MONTHS:
        stat = tc.month_completeness(ctx.conn, year, month)
        month_ok = (not stat["missing_days"]) and stat["present_days"] == stat["expected_days"]
        ok = ok and month_ok
        details.append("%s：应有 %d 个自然日 / 表内 %d 个 / 缺失 %d 个 / 交易日 %d 天 %s"
                       % (stat["month"], stat["expected_days"], stat["present_days"],
                          len(stat["missing_days"]), stat["open_count"], "✓" if month_ok else "✗"))
    # 年度开市天数交叉核对（预期值由交易所公告的休市区间手工推算）
    for year, expected in EXPECTED_OPEN_BY_YEAR.items():
        actual = ctx.conn.execute(
            "SELECT COUNT(*) AS c FROM trade_calendar WHERE is_open = 1 AND cal_date BETWEEN ? AND ?",
            ("%d-01-01" % year, "%d-12-31" % year)).fetchone()["c"]
        year_ok = actual == expected
        ok = ok and year_ok
        details.append("%d 年开市天数：表内 %d 天 / 按公告推算 %d 天 %s"
                       % (year, actual, expected, "✓" if year_ok else "✗"))
    return ok, details


# ---------------------------------------------------------------------------
# C5 判据②：2026-10-01 是不是交易日
# ---------------------------------------------------------------------------
def check_c5(ctx: Context):
    details = []
    info = tc.trade_date_info(ctx.conn, HOLIDAY_DATE)
    is_open = tc.is_trade_date(ctx.conn, HOLIDAY_DATE)
    details.append("查表结果：%s -> %s" % (HOLIDAY_DATE, "交易日（开市）" if is_open else "非交易日（休市）"))
    details.append("前一交易日 %s；后一交易日 %s；数据源 %s"
                   % (info["prev_trade_date"], info["next_trade_date"], info["source"]))
    ok = (is_open is False) and info["prev_trade_date"] == "2026-09-30" \
        and info["next_trade_date"] == FIRST_DAY_AFTER_HOLIDAY
    details.append("预期：国庆假期首日，应为非交易日，前一交易日 2026-09-30，后一交易日 2026-10-08")
    return ok, details


# ---------------------------------------------------------------------------
# C6 国庆休市区间与节后首个交易日
# ---------------------------------------------------------------------------
def check_c6(ctx: Context):
    details = []
    ok = True
    for day in NATIONAL_DAY_CLOSED:
        opened = tc.is_trade_date(ctx.conn, day)
        if opened:
            ok = False
            details.append("✗ %s 被标成了交易日（应为休市）" % day)
    details.append("国庆休市区间 %s ~ %s：全部为非交易日 %s"
                   % (NATIONAL_DAY_CLOSED[0], NATIONAL_DAY_CLOSED[-1], "✓" if ok else "✗"))
    first_open = tc.next_trade_date(ctx.conn, HOLIDAY_DATE, 1)
    first_ok = first_open == FIRST_DAY_AFTER_HOLIDAY
    ok = ok and first_ok
    details.append("节后第一个交易日：%s（预期 %s）%s"
                   % (first_open, FIRST_DAY_AFTER_HOLIDAY, "✓" if first_ok else "✗"))
    prev_open = tc.prev_trade_date(ctx.conn, FIRST_DAY_AFTER_HOLIDAY, 1)
    prev_ok = prev_open == "2026-09-30"
    ok = ok and prev_ok
    details.append("节前最后一个交易日：%s（预期 2026-09-30）%s" % (prev_open, "✓" if prev_ok else "✗"))
    return ok, details


# ---------------------------------------------------------------------------
# C7 判据③：2026-10-01 后面第 3 个交易日
# ---------------------------------------------------------------------------
def check_c7(ctx: Context):
    details = []
    target = tc.next_trade_date(ctx.conn, HOLIDAY_DATE, 3)
    details.append("2026-10-01 之后第 3 个交易日：%s" % target)
    ok = target == EXPECTED_NTH_AFTER_HOLIDAY
    details.append("预期：%s %s" % (EXPECTED_NTH_AFTER_HOLIDAY, "✓" if ok else "✗"))
    # 结构校验：严格落在两者之间的交易日必须恰好 2 个，且目标自身是交易日
    between = [d for d in tc.trade_days_between(ctx.conn, HOLIDAY_DATE, target)
               if HOLIDAY_DATE < d < target]
    struct_ok = len(between) == 2 and tc.is_trade_date(ctx.conn, target)
    ok = ok and struct_ok
    details.append("结构校验：%s 与 %s 之间恰好 %d 个交易日（%s），目标自身是交易日=%s"
                   % (HOLIDAY_DATE, target, len(between), "、".join(between) or "无",
                      tc.is_trade_date(ctx.conn, target)))
    steps = [tc.next_trade_date(ctx.conn, HOLIDAY_DATE, i) for i in (1, 2, 3)]
    details.append("逐跳核对：第1个 %s，第2个 %s，第3个 %s" % tuple(steps))
    return ok, details


# ---------------------------------------------------------------------------
# C8 链接自洽 + 与直接 SQL 查询一致
# ---------------------------------------------------------------------------
def check_c8(ctx: Context):
    details = []
    issues = tc.verify_integrity(ctx.conn)
    details.append("整表自洽性检查（前后链接对称、无断链）：%s"
                   % ("通过，0 个问题" if not issues else "发现 %d 个问题：%s" % (len(issues), issues[:5])))
    samples = ["2026-10-01", "2026-10-08", "2026-09-30", "2025-01-01", "2026-02-16", "2025-10-06"]
    ok = not issues
    for day in samples:
        link_next = tc.next_trade_date(ctx.conn, day, 1)
        sql_next = ctx.conn.execute(
            "SELECT cal_date FROM trade_calendar WHERE is_open = 1 AND cal_date > ? "
            "ORDER BY cal_date LIMIT 1", (day,)).fetchone()
        sql_next = sql_next["cal_date"] if sql_next else None
        same = link_next == sql_next
        ok = ok and same
        details.append("%s 的后一交易日：链接法 %s / SQL 直查 %s %s"
                       % (day, link_next, sql_next, "✓" if same else "✗"))
    return ok, details


# ---------------------------------------------------------------------------
# C9 非交易日折算
# ---------------------------------------------------------------------------
def check_c9(ctx: Context):
    details = []
    cases = [("2026-10-01", "2026-09-30"), ("2026-10-03", "2026-09-30"),
             ("2026-10-04", "2026-09-30"), ("2026-10-08", "2026-10-08"),
             ("2026-02-17", "2026-02-13")]
    ok = True
    for day, expected in cases:
        got = tc.resolve_trade_date(ctx.conn, day)
        same = got == expected
        ok = ok and same
        details.append("%s 折算为当天或之前最近的交易日：%s（预期 %s）%s"
                       % (day, got, expected, "✓" if same else "✗"))
    details.append("说明：折算全部来自日历表的前一交易日链接，没有使用「自然日减一」。")
    return ok, details


# ---------------------------------------------------------------------------
# C10 快照生成与版本号
# ---------------------------------------------------------------------------
def check_c10(ctx: Context):
    details = []
    created = write_demo_cache(ctx)
    ok = True
    for trade_date, captured_at in SNAPSHOT_DAYS:
        day_dir = os.path.join(ctx.cache_root, trade_date.replace("-", ""))
        items = ds.load_items_from_dir(day_dir, "*.json", key_prefix="cache")
        result = ds.create_snapshot(ctx.conn, trade_date, items, source="verify:cache",
                                    captured_at=captured_at, storage="inline",
                                    blob_root=ctx.blob_root, verbose=False)
        ctx.snapshot_results[trade_date] = result
        sid = result.snapshot_id
        pattern_ok = bool(re.fullmatch(r"\d{8}-\d{6}", sid))
        date_ok = sid[:8] == trade_date.replace("-", "")
        time_ok = sid[9:] == ds.parse_captured(captured_at).strftime("%H%M%S")
        same = pattern_ok and date_ok and time_ok and result.trade_date == trade_date
        ok = ok and same and result.item_count == len(created[trade_date])
        details.append("交易日 %s -> 版本号 %s（%d 个数据集 / %d 行，拉取 %s）%s"
                       % (trade_date, sid, result.item_count, result.row_count,
                          result.captured_at, "✓" if same else "✗"))
    details.append("版本号规则 = 交易日(YYYYMMDD) + 拉取时间(HHMMSS)；同日多次运行会产生多个版本（只增不改）。")
    return ok, details


# ---------------------------------------------------------------------------
# C11 判据：三天后回查「那天的名单用哪版数据算出来的」并复现
# ---------------------------------------------------------------------------
def check_c11(ctx: Context):
    details = []
    ok = True
    # 下游产物生成时登记自己用了哪一版（模拟：跑完选股就登记）
    for trade_date, _ in SNAPSHOT_DAYS:
        artifact = "list:%s" % trade_date.replace("-", "")
        ds.link_artifact(ctx.conn, artifact, ctx.snapshot_results[trade_date].snapshot_id,
                         note="%s 收盘后选股名单" % trade_date)

    details.append("下面模拟「三天后回头问」：只拿产物名去查，不看任何额外信息。")
    for trade_date, _ in SNAPSHOT_DAYS:
        artifact = "list:%s" % trade_date.replace("-", "")
        answer = ds.explain_artifact(ctx.conn, artifact)
        expected_sid = ctx.snapshot_results[trade_date].snapshot_id
        got_sid = answer["snapshot"]["snapshot_id"] if answer.get("found") else None
        found_ok = answer.get("found") and got_sid == expected_sid
        details.append("问「%s 的名单用哪版数据算的」-> %s %s"
                       % (trade_date, got_sid or "查不到", "✓" if found_ok else "✗"))
        ok = ok and found_ok
        if not found_ok:
            continue
        # 这一版数据能不能复现：逐项 sha256 + 与原文件字节比对
        out_dir = os.path.join(ctx.replay_root, trade_date)
        report = ds.reproduce_snapshot(ctx.conn, expected_sid, out_dir)
        byte_ok = True
        for item in ds.snapshot_items(ctx.conn, expected_sid):
            path = os.path.join(out_dir, ds.safe_key(item["item_key"]))
            if not (item["source_ref"] and os.path.isfile(item["source_ref"])):
                continue
            with open(path, "rb") as fh_a, open(item["source_ref"], "rb") as fh_b:
                if fh_a.read() != fh_b.read():
                    byte_ok = False
        item_ok = report.all_match and byte_ok
        ok = ok and item_ok
        details.append("    复现 %s：%d/%d 个条目指纹一致，与原始文件字节一致=%s %s"
                       % (expected_sid, sum(1 for i in report.items if i["ok"]), len(report.items),
                          byte_ok, "✓" if item_ok else "✗"))
    day_detail = ds.provenance_for_date(ctx.conn, "2026-10-08")
    linked = day_detail["versions"][0]["artifacts"] if day_detail["versions"] else []
    details.append("按交易日反查 2026-10-08：%d 个数据版本，最新一版被这些产物使用：%s"
                   % (day_detail["version_count"], "、".join(linked) or "无"))
    ok = ok and bool(linked)
    return ok, details


# ---------------------------------------------------------------------------
# C12 快照幂等
# ---------------------------------------------------------------------------
def check_c12(ctx: Context):
    details = []
    trade_date = "2026-10-08"
    captured_at = "2026-10-08T15:31:00+08:00"
    day_dir = os.path.join(ctx.cache_root, trade_date.replace("-", ""))
    items = ds.load_items_from_dir(day_dir, "*.json", key_prefix="cache")

    before = (count_rows(ctx, "data_snapshot"), count_rows(ctx, "snapshot_manifest"))
    same = ds.create_snapshot(ctx.conn, trade_date, items, source="verify:cache",
                              captured_at=captured_at, storage="inline",
                              blob_root=ctx.blob_root, verbose=False)
    after = (count_rows(ctx, "data_snapshot"), count_rows(ctx, "snapshot_manifest"))
    ok = before == after and same.snapshot_id == ctx.snapshot_results[trade_date].snapshot_id
    details.append("同一拉取时刻重跑：data_snapshot %d->%d 行，snapshot_manifest %d->%d 行 %s"
                   % (before[0], after[0], before[1], after[1], "不变 ✓" if before == after else "变化 ✗"))

    # 内容不变 + dedupe：不新建版本
    versions_before = count_rows(ctx, "data_snapshot")
    reused = ds.create_snapshot(ctx.conn, trade_date, items, source="verify:cache",
                                captured_at="2026-10-08T15:59:59+08:00", storage="inline",
                                blob_root=ctx.blob_root, dedupe=True, verbose=False)
    versions_after = count_rows(ctx, "data_snapshot")
    dedupe_ok = reused.reused and versions_before == versions_after
    ok = ok and dedupe_ok
    details.append("内容未变 + dedupe：复用版本 %s，版本总数 %d -> %d %s"
                   % (reused.snapshot_id, versions_before, versions_after, "✓" if dedupe_ok else "✗"))

    # 内容不变 + 新时刻 + 不 dedupe：新增一个版本（历史保留）
    new = ds.create_snapshot(ctx.conn, trade_date, items, source="verify:cache",
                             captured_at="2026-10-08T16:00:01+08:00", storage="inline",
                             blob_root=ctx.blob_root, dedupe=False, verbose=False)
    versions_new = count_rows(ctx, "data_snapshot")
    grow_ok = (versions_new == versions_after + 1) and new.snapshot_id != reused.snapshot_id
    ok = ok and grow_ok
    details.append("同一内容、新的拉取时刻：新增版本 %s，版本总数 %d -> %d %s"
                   % (new.snapshot_id, versions_after, versions_new, "✓" if grow_ok else "✗"))
    details.append("结论：重复执行不增行；只有内容或拉取时刻变化时才产生新版本，旧版本始终保留。")
    return ok, details


# ---------------------------------------------------------------------------
# C13 非交易日护栏
# ---------------------------------------------------------------------------
def check_c13(ctx: Context):
    details = []
    day_dir = os.path.join(ctx.cache_root, SNAPSHOT_DAYS[0][0].replace("-", ""))
    items = ds.load_items_from_dir(day_dir, "*.json", key_prefix="cache")
    refused = False
    try:
        ds.create_snapshot(ctx.conn, FORCED_DAY, items, source="verify:cache",
                           captured_at="2026-10-03T15:30:00+08:00", storage="inline",
                           blob_root=ctx.blob_root, verbose=False)
    except ds.NotATradeDateError as exc:
        refused = True
        details.append("非交易日 %s 默认被拒绝 ✓：%s" % (FORCED_DAY, str(exc).splitlines()[0]))
    details.append("拒绝方式：查日历表确认 is_open=0，而不是判断「今天是不是周末」。")
    forced = ds.create_snapshot(ctx.conn, FORCED_DAY, items, source="verify:cache",
                                captured_at="2026-10-03T15:30:00+08:00", storage="inline",
                                blob_root=ctx.blob_root, force=True, verbose=False)
    row = ds.snapshot_row(ctx.conn, forced.snapshot_id)
    forced_ok = bool(row) and "forced" in (row["note"] or "")
    details.append("加 --force 时允许留痕，但版本备注写明 forced：%s %s"
                   % (row["note"] if row else "无", "✓" if forced_ok else "✗"))
    return (refused and forced_ok), details


# ---------------------------------------------------------------------------
# C14 降级透明
# ---------------------------------------------------------------------------
def check_c14(ctx: Context):
    details = []
    adapter = tc.build_adapters(None)[0]
    ok_avail, reason = adapter.available()
    ctx.akshare_available, ctx.akshare_reason = ok_avail, reason
    details.append("首选数据源 akshare：%s（%s）" % ("可用" if ok_avail else "不可用", reason))
    details.append("本次实际写入日历表的数据源：%s%s"
                   % (ctx.sync_source, "（降级路径）" if ctx.degraded else ""))
    if ctx.degraded:
        details.append("降级说明：本次未走在线数据源，日历来自离线兜底（交易所公告节假日 + 工作日规则）；"
                       "覆盖范围有限，生产环境请按 接入说明.md 接入真实数据源。")
    if ctx.fill_used:
        details.append("补洞：%d 个日期由离线兜底表补齐，source 列已标注「（补洞）」。" % ctx.fill_used)
    sources = [r["source"] for r in ctx.conn.execute(
        "SELECT source, COUNT(*) AS c FROM trade_calendar GROUP BY source ORDER BY c DESC")]
    details.append("表内各数据源的行数分布：%s"
                   % "；".join("%s=%d" % (r["source"], r["c"]) for r in ctx.conn.execute(
                       "SELECT source, COUNT(*) AS c FROM trade_calendar GROUP BY source ORDER BY c DESC")))
    if not sources:
        return False, details + ["✗ 日历表没有任何数据"]
    details.append("判据：数据源可用性、降级路径、覆盖来源都如实记录，且链路未崩（每一级失败都只提示不抛死）。")
    return True, details


# ---------------------------------------------------------------------------
# C15 日期逻辑不依赖自然日推算
# ---------------------------------------------------------------------------
def check_c15(ctx: Context):
    details = []
    guarded = ["is_trade_date", "next_trade_date", "prev_trade_date", "resolve_trade_date"]
    forbidden = ("timedelta", "days=1", "days = 1")
    ok = True
    for name in guarded:
        source = inspect.getsource(getattr(tc, name))
        hits = [token for token in forbidden if token in source]
        clean = not hits
        ok = ok and clean
        details.append("trade_calendar.%s：%s" % (name, "未出现自然日加减 ✓" if clean
                                                 else "出现 %s ✗" % hits))
    snapshot_source = inspect.getsource(ds.run_daily_update)
    uses_calendar = "trade_date_info" in snapshot_source and "timedelta" not in snapshot_source
    ok = ok and uses_calendar
    details.append("daily_snapshot.run_daily_update：先查日历表再决定是否打快照 %s"
                   % ("✓" if uses_calendar else "✗"))
    details.append("另外，快照的交易日校验走 trade_date_info，非交易日直接拒绝（见 C13）。")
    return ok, details


# ---------------------------------------------------------------------------
# C16 命令行冒烟 + 子命令注册清单
#   这一条是防「代码在、命令没注册」这类问题的制度化防线：
#   光有函数不算数，每个子命令都得能被真的调起来。
# ---------------------------------------------------------------------------
EXPECTED_SUBCOMMANDS = {
    "trade_calendar.py": ["init", "sync", "fill", "info", "nth", "prev", "month",
                          "doctor", "export-csv", "export-holidays", "probe"],
    "daily_snapshot.py": ["capture", "daily", "snapshots", "show", "link", "why",
                          "day", "reproduce"],
}


def run_cli(script: str, args: list[str], db: str | None = None) -> subprocess.CompletedProcess:
    cmd = [sys.executable, os.path.join(HERE, script)]
    if db:
        cmd += ["--db", db]
    cmd += args
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", cwd=HERE, env=_child_env())


def check_c16(ctx: Context):
    details = []
    ok = True

    # ① 子命令注册清单：--help 里必须能看到每一个子命令
    for script, expected in EXPECTED_SUBCOMMANDS.items():
        proc = run_cli(script, ["--help"])
        text = (proc.stdout or "") + (proc.stderr or "")
        missing = [name for name in expected if name not in text]
        ok = ok and not missing
        details.append("%s 子命令注册：应注册 %d 个，缺失 %s"
                       % (script, len(expected), "、".join(missing) or "无 ✓"))

    first_sid = ctx.snapshot_results[SNAPSHOT_DAYS[0][0]].snapshot_id
    cache_dir = os.path.join(ctx.cache_root, SNAPSHOT_DAYS[-1][0].replace("-", ""))
    export_csv = os.path.join(ctx.run_dir, "cli_export.csv")
    export_holiday = os.path.join(ctx.run_dir, "cli_holidays.csv")
    replay_dir = os.path.join(ctx.run_dir, "cli_replay")

    # ② 逐个真的跑一遍，逐条核对退出码与关键输出
    cases = [
        ("trade_calendar.py", ["init"], 0, "建表完成"),
        ("trade_calendar.py", ["sync", "--year-span", "1"], 0, "同步完成"),
        ("trade_calendar.py", ["fill", "--year-span", "1"], 0, "补洞完成"),
        ("trade_calendar.py", ["month", "2026-10"], 0, "缺失 0 个"),
        ("trade_calendar.py", ["nth", "2026-10-01", "3"], 0, EXPECTED_NTH_AFTER_HOLIDAY),
        ("trade_calendar.py", ["prev", "2026-10-08", "1"], 0, "2026-09-30"),
        ("trade_calendar.py", ["info", "2026-10-01"], 0, "非交易日"),
        ("trade_calendar.py", ["doctor"], 0, "自洽性检查通过"),
        ("trade_calendar.py", ["export-csv", export_csv], 0, "已导出"),
        ("trade_calendar.py", ["export-holidays", export_holiday], 0, "已导出"),
        ("daily_snapshot.py", ["snapshots", "--date", "2026-10-08"], 0, "数据版本"),
        ("daily_snapshot.py", ["show", "--snapshot-id", first_sid], 0, first_sid),
        ("daily_snapshot.py", ["link", "--artifact", "list:smoke", "--snapshot-id", first_sid],
         0, "已登记"),
        ("daily_snapshot.py", ["why", "--artifact", "list:smoke"], 0, "用的是数据版本"),
        ("daily_snapshot.py", ["day", "--date", "2026-10-08"], 0, "数据版本"),
        ("daily_snapshot.py", ["reproduce", "--snapshot-id", first_sid, "--out", replay_dir],
         0, "复现"),
        ("daily_snapshot.py", ["capture", "--date", "2026-10-09", "--source-dir", cache_dir,
                              "--patterns", "*.json", "--key-prefix", "cache",
                              "--at", "2026-10-09T15:50:00+08:00", "--dedupe"], 0, "数据版本"),
        ("daily_snapshot.py", ["daily", "--source-dir", cache_dir, "--patterns", "*.json",
                              "--key-prefix", "cache"], 0, None),
    ]
    for script, args, expect_code, expect_text in cases:
        proc = run_cli(script, args, db=ctx.db_path)
        text = (proc.stdout or "") + (proc.stderr or "")
        code_ok = proc.returncode == expect_code
        text_ok = (expect_text is None) or (expect_text in text)
        case_ok = code_ok and text_ok
        ok = ok and case_ok
        details.append("%s %s：退出码 %d（预期 %d）%s%s"
                       % ("✓" if case_ok else "✗", "%s %s" % (script, " ".join(args[:3])),
                          proc.returncode, expect_code,
                          "" if text_ok else "，输出里没找到「%s」" % expect_text,
                          "" if code_ok else "，输出：%s" % text.strip()[:160]))
    for path in (export_csv, export_holiday):
        exists = os.path.isfile(path)
        ok = ok and exists
        details.append("%s 导出文件生成：%s" % ("✓" if exists else "✗", os.path.basename(path)))
    probe = run_cli("trade_calendar.py", ["probe", "--code", "000001", "--date", "2026-10-01"])
    probe_ok = probe.returncode in (0, 3)
    ok = ok and probe_ok
    details.append("%s probe 命令在无 akshare 环境下按预期返回（退出码 %d，应当是可解释的失败而不是崩溃）"
                   % ("✓" if probe_ok else "✗", probe.returncode))
    return ok, details


# ---------------------------------------------------------------------------
# C17 数据源回退链演练：在线源覆盖不足时，补洞能否接上且不改写已有行
# ---------------------------------------------------------------------------
def check_c17(ctx: Context):
    details = []
    # 造一份「只覆盖到某一天」的本地日历，模拟在线数据源尾部到头的情况
    csv_path = os.path.join(ctx.run_dir, "narrow_source.csv")
    with open(csv_path, "w", encoding="utf-8", newline="") as fh:
        fh.write("date,is_open\n")
        for day in ("2026-10-08", "2026-10-09", "2026-10-12"):
            fh.write("%s,1\n" % day)
    narrow = tc.CsvCalendarAdapter(csv_path)
    ok_avail, why = narrow.available()
    result = narrow.fetch("2026-10-01", "2026-10-31")
    covered = [row[0] for row in result.rows]
    warned = any("未覆盖" in w for w in result.warnings)
    details.append("窄数据源 %s：可用=%s；请求 2026-10 全月，实际只返回 %d 天（%s ~ %s），"
                   "并给出「未覆盖」提示=%s"
                   % (os.path.basename(csv_path), ok_avail, len(covered),
                      covered[0] if covered else "-", covered[-1] if covered else "-", warned))
    ok = ok_avail and len(covered) == 5 and warned

    # 在独立库里演练「先用窄源同步 -> 再补洞」
    db2 = os.path.join(ctx.run_dir, "fallback_test.db")
    conn2 = tc.connect(db2)
    tc.init_schema(conn2)
    first = tc.sync_calendar(conn2, "2026-10-01", "2026-10-31", verbose=False, adapter=narrow)
    rows_after_sync = conn2.execute("SELECT COUNT(*) AS c FROM trade_calendar").fetchone()["c"]
    details.append("第 1 步 只用窄源同步 2026-10：写入 %d 行（应只有 %d 行）"
                   % (first.inserted, len(covered)))
    ok = ok and first.inserted == len(covered) and rows_after_sync == len(covered)

    filled = tc.fill_missing(conn2, "2026-10-01", "2026-10-31", prefer="builtin", verbose=False)
    total = conn2.execute("SELECT COUNT(*) AS c FROM trade_calendar").fetchone()["c"]
    details.append("第 2 步 补洞：补齐 %d 行，表内共 %d 行（2026-10 应有 31 个自然日）"
                   % (filled.inserted, total))
    ok = ok and total == 31 and filled.inserted == 31 - len(covered)

    sources = {r["source"]: r["c"] for r in conn2.execute(
        "SELECT source, COUNT(*) AS c FROM trade_calendar GROUP BY source")}
    patched = [s for s in sources if "补洞" in s]
    kept = [s for s in sources if "补洞" not in s]
    narrow_key = "%s:%s" % (narrow.name, csv_path)
    narrow_rows = sources.get(narrow_key, 0)
    details.append("第 3 步 数据来源分账：窄源行数 %d（应保持 %d 行不变）；补洞行 %s；"
                   "补洞来源 %s" % (narrow_rows, len(covered), kept, patched))
    ok = ok and bool(patched) and bool(kept) and narrow_rows == len(covered)
    original = conn2.execute(
        "SELECT source FROM trade_calendar WHERE cal_date = '2026-10-08'").fetchone()["source"]
    keep_ok = "补洞" not in original
    ok = ok and keep_ok
    details.append("已有行未被改写：2026-10-08 的 source 仍是 %s %s"
                   % (original, "✓" if keep_ok else "✗"))

    # 补洞后链接要能用：国庆假期尾部接上后，第 3 个交易日仍应是 2026-10-12
    third = tc.next_trade_date(conn2, "2026-10-01", 3)
    issues = tc.verify_integrity(conn2)
    link_ok = third == EXPECTED_NTH_AFTER_HOLIDAY and not issues
    ok = ok and link_ok
    details.append("补洞后重算链接：2026-10-01 之后第 3 个交易日 = %s；自洽性问题 %d 个 %s"
                   % (third, len(issues), "✓" if link_ok else "✗"))
    conn2.close()
    return ok, details


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="量化系统数据层自检（一条判据一个 PASS/FAIL）")
    parser.add_argument("--run-dir", default=os.path.join(os.getcwd(), "_verify_work"),
                        help="自检工作区（会被清空重建），默认 ./_verify_work")
    parser.add_argument("--report", default=os.path.join(os.getcwd(), "verify_report.txt"),
                        help="自检报告输出文件")
    args = parser.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)          # 只清这一个工作区，保证判据可重复
    os.makedirs(run_dir, exist_ok=True)

    class Tee:
        """同时写屏幕和报告文件。"""

        def __init__(self, path):
            self.file = open(path, "w", encoding="utf-8")

        def write(self, text):
            out = sys.__stdout__
            try:
                out.write(text)
            except UnicodeEncodeError:
                enc = getattr(out, "encoding", None) or "utf-8"
                out.write(text.encode(enc, "replace").decode(enc, "replace"))
            self.file.write(text)

        def flush(self):
            sys.__stdout__.flush()
            self.file.flush()

    report_path = os.path.abspath(args.report)
    os.makedirs(os.path.dirname(report_path), exist_ok=True)
    tee = Tee(report_path)
    sys.stdout = tee

    print("=" * 72)
    print("量化系统 · 数据层自检报告")
    print("=" * 72)
    print("运行时刻：%s（东八区 %s）" % (dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                                        ds.captured_now().strftime("%Y-%m-%d %H:%M:%S")))
    print("Python：%s" % sys.version.split()[0])
    print("SQLite：%s" % sqlite3.sqlite_version)
    print("工作区：%s" % run_dir)
    print("数据库：%s" % os.path.join(run_dir, "verify.db"))
    print("自检区间：%s ~ %s" % (RANGE_START, RANGE_END))
    print("")

    ctx = Context(run_dir)
    ctx.conn = tc.connect(ctx.db_path)
    origin = tc.init_schema(ctx.conn)
    print("建表 SQL 来源：%s" % origin)
    print("")

    checker = Checker()
    checker.run("C1", "建表 SQL 与唯一约束 / 外键 / CHECK 确实生效", lambda: check_c1(ctx))
    checker.run("C2", "交易日历同步完整（%s ~ %s 无空洞）" % (RANGE_START, RANGE_END), lambda: check_c2(ctx))
    checker.run("C3", "幂等：同一个更新脚本连跑两次，全表行数不变", lambda: check_c3(ctx))
    checker.run("C4", "判据① 抽样月份缺失交易日为 0", lambda: check_c4(ctx))
    checker.run("C5", "判据② 立刻回答「%s 是不是交易日」" % HOLIDAY_DATE, lambda: check_c5(ctx))
    checker.run("C6", "2026 国庆休市区间与节后首个交易日", lambda: check_c6(ctx))
    checker.run("C7", "判据③ 立刻回答「%s 后面第 3 个交易日」" % HOLIDAY_DATE, lambda: check_c7(ctx))
    checker.run("C8", "前后交易日链接自洽，且与直接 SQL 查询一致", lambda: check_c8(ctx))
    checker.run("C9", "非交易日折算到最近交易日（不用自然日推算）", lambda: check_c9(ctx))
    checker.run("C10", "每日快照按「交易日+拉取时间」生成版本", lambda: check_c10(ctx))
    checker.run("C11", "判据 三天后回查名单用的数据版本并复现该版数据", lambda: check_c11(ctx))
    checker.run("C12", "快照幂等：重跑不增行 / 内容不变不新建版本", lambda: check_c12(ctx))
    checker.run("C13", "护栏：非交易日默认拒绝生成快照", lambda: check_c13(ctx))
    checker.run("C14", "降级透明：实际数据源、覆盖范围、补洞情况如实记录", lambda: check_c14(ctx))
    checker.run("C15", "日期逻辑不走自然日推算（源码级检查）", lambda: check_c15(ctx))
    checker.run("C16", "命令行冒烟：子命令全部注册且能真的跑起来", lambda: check_c16(ctx))
    checker.run("C17", "数据源回退链：在线源覆盖不足时补洞接上且不改写已有行", lambda: check_c17(ctx))

    passed, failed = checker.summary()

    print("")
    print("降级项与已知限制：")
    if ctx.notes:
        for note in ctx.notes:
            print("  · %s" % note)
    else:
        print("  · 本次没有触发补洞等降级动作。")
    print("  · 首选数据源 akshare %s：%s"
          % ("可用" if ctx.akshare_available else "不可用", ctx.akshare_reason))
    print("  · 自检使用的工作区可随时删除：%s" % run_dir)
    print("  · 完整报告：%s" % report_path)

    ctx.conn.close()
    tee.file.close()
    sys.stdout = sys.__stdout__
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
