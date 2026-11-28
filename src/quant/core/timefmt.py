# -*- coding: utf-8 -*-
"""时间戳唯一口径（timefmt-0.1.0，2026-10-26 巡检 #16「时区混用」）。

一句话：**全库时间戳只有一个时区偏移，写入口只有一个。**

要治的病
--------
实测同一台机器、同一个库，时间戳分两派：

    +00:00    audit_event.ts / audit_verify.verified_at
              order_status.updated_at / timing_guard_log.ts
    +08:00    signal_run.created_at / signal_backtest_run.created_at
              pool_backtest_run.created_at / portfolio_run.created_at
              reconciliation.run_at / simulation_run.created_at
              param_baseline.updated_at / signal_row.created_at
              data_snapshot.captured_at

字符串前 19 位一模一样，后缀差 8 小时。后果不是"看起来不整齐"，而是
**按字符串比较就错**：`'2026-10-23T19:42:19+00:00'` 与
`'2026-10-23T19:42:19+08:00'` 在 ORDER BY 里紧挨着，实际相差 8 小时 ——
一次"先告警还是先跑完"的因果判断会因此颠倒，而这种错不会报任何错。

为什么统一成 +08:00 而不是 UTC
------------------------------
① 本项目的业务语义全是北京时间（交易日、收盘、盘前盘后）；
② 13 张表里 9 张已经是 +08:00，改 UTC 要动 9 张表，改 +08:00 只动 4 张；
③ 换算后**同一时刻的绝对时间不变**，只是表达方式统一，不改任何业务数据。

规矩
----
    · 写：一律 `now_iso()`（带 +08:00）或 `now_naive()`（表里只存本地时刻时）。
    · 读：一律 `parse()` 再比较，**不许**直接比字符串。
    · 判：`scan_offsets()` 给出全库偏移分布，出现第二种偏移就是 P1。
"""

from __future__ import annotations

import datetime as dt
import re
import sqlite3
from typing import Dict, Iterator, Optional, Tuple

TIMEFMT_VERSION = "timefmt-0.1.0"

# 唯一口径：东八区（业务语义 = 北京时间）
LOCAL_TZ = dt.timezone(dt.timedelta(hours=8), "Asia/Shanghai")
TZ_SUFFIX = "+08:00"

# 只认带偏移的 ISO8601（日期本身不带）
_ISO_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*(Z|[+-]\d{2}:?\d{2})?$")

# 里程：哪些列是时间戳（迁移与审计都按这张表扫，别自己另写一份）
TIMESTAMP_COLUMNS: Tuple[Tuple[str, str], ...] = (
    ("audit_event", "ts"),
    ("audit_verify", "verified_at"),
    ("data_snapshot", "captured_at"),
    ("data_snapshot", "created_at"),
    ("order_status", "updated_at"),
    ("param_baseline", "updated_at"),
    ("pool_backtest_run", "created_at"),
    ("portfolio_run", "created_at"),
    ("reconciliation", "run_at"),
    ("signal_backtest_run", "created_at"),
    ("signal_row", "created_at"),
    ("signal_run", "created_at"),
    ("simulation_run", "created_at"),
    ("timing_guard_log", "ts"),
    ("holdout_usage", "consumed_at"),
    ("holdout_ticket", "opened_at"),
    ("holdout_ticket", "closed_at"),
    ("pool_registry", "generated_at"),
)


# ---------------------------------------------------------------------------
# 写
# ---------------------------------------------------------------------------
def now() -> dt.datetime:
    """当前**本地**时刻（带 +08:00）。"""
    return dt.datetime.now(LOCAL_TZ)


def now_iso(timespec: str = "seconds") -> str:
    """当前时刻的规范写法：`2026-10-26T11:57:37+08:00`。

    新代码一律用这个写时间戳。要"重跑同一版本"时把结果传回 `iso()`。
    """
    return iso(now(), timespec)


def now_naive(timespec: str = "seconds") -> str:
    """当前本地时刻但不带偏移：`2026-10-26T11:57:37`。

    只在表里明确"这一列只存本地时刻"时用。能用 now_iso 就别用这个 ——
    不带偏移的串无法判断是哪一时刻，是时区混用的源头。
    """
    return now().strftime("%Y-%m-%dT%H:%M:%S" if timespec == "seconds"
                          else "%Y-%m-%dT%H:%M:%S.%f")


def iso(moment: Optional[dt.datetime], timespec: str = "seconds") -> str:
    """把一个 datetime 规范成 +08:00 的 ISO 串。naive 视为本地时刻。"""
    if moment is None:
        return ""
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=LOCAL_TZ)
    return moment.astimezone(LOCAL_TZ).isoformat(timespec=timespec)


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------
def parse(value) -> Optional[dt.datetime]:
    """把库里的时间戳解析成**带时区**的 datetime。解析不了返回 None。

    没有偏移的串按本地时刻理解（这是本项目的既有约定：naive = 北京时间）。
    """
    if value is None:
        return None
    if isinstance(value, dt.datetime):
        return value if value.tzinfo else value.replace(tzinfo=LOCAL_TZ)
    s = str(value).strip()
    if not s:
        return None
    m = _ISO_RE.match(s)
    if not m:
        # 纯日期
        try:
            return dt.datetime.fromisoformat(s[:10]).replace(tzinfo=LOCAL_TZ)
        except ValueError:
            return None
    day, clock, off = m.groups()
    clock = clock if clock.count(":") == 2 else clock + ":00"
    tz = LOCAL_TZ
    if off:
        if off in ("Z", "z"):
            tz = dt.timezone.utc
        else:
            sign = 1 if off[0] == "+" else -1
            body = off[1:].replace(":", "")
            tz = dt.timezone(sign * dt.timedelta(hours=int(body[:2]),
                                                 minutes=int(body[2:4])))
    try:
        return dt.datetime.fromisoformat("%sT%s" % (day, clock)).replace(tzinfo=tz)
    except ValueError:
        return None


def offset_of(value) -> str:
    """这条时间戳用的是哪个偏移（`+08:00` / `+00:00` / `''`=没写）。"""
    m = _ISO_RE.match(str(value or "").strip())
    if not m:
        return ""
    off = m.group(3) or ""
    if not off:
        return ""
    if off.upper() == "Z":
        return "+00:00"
    body = off[1:].replace(":", "")
    return "%s%s:%s" % (off[0], body[:2], body[2:4])


def same_instant(a, b, tolerance_sec: float = 0.0) -> bool:
    """两条时间戳是不是同一个时刻（**先解析再比**，不是比字符串）。"""
    da, db_ = parse(a), parse(b)
    if da is None or db_ is None:
        return False
    return abs((da - db_).total_seconds()) <= tolerance_sec


def to_local_str(value, timespec: str = "seconds") -> str:
    """换成规范写法（+08:00）。已经是规范写法就原样返回（幂等）。"""
    d = parse(value)
    return iso(d, timespec) if d else str(value or "")


# ---------------------------------------------------------------------------
# 迁移 / 体检
# ---------------------------------------------------------------------------
def _table_cols(conn: sqlite3.Connection, table: str) -> list:
    try:
        return [str(r[1]) for r in conn.execute('PRAGMA table_info("%s")' % table)]
    except sqlite3.Error:
        return []


def scan_offsets(conn: sqlite3.Connection,
                 columns=TIMESTAMP_COLUMNS) -> Dict[str, Dict[str, int]]:
    """全库时间戳偏移分布：{ '表.列': {'+08:00': n, '+00:00': m} }。

    只统计**存在**的表/列，缺表不报错（不同模块可能没建表）。
    """
    out: Dict[str, Dict[str, int]] = {}
    for table, col in columns:
        cols = _table_cols(conn, table)
        if col not in cols:
            continue
        dist: Dict[str, int] = {}
        try:
            rows = conn.execute(
                'SELECT "%s" FROM "%s" WHERE "%s" IS NOT NULL AND "%s" <> \'\''
                % (col, table, col, col)).fetchall()
        except sqlite3.Error:
            continue
        for (v,) in rows:
            off = offset_of(v)
            dist[off] = dist.get(off, 0) + 1
        if dist:
            out["%s.%s" % (table, col)] = dist
    return out


def mixed_columns(conn: sqlite3.Connection) -> Dict[str, Dict[str, int]]:
    """既出现过 +08:00 又出现过 +00:00 的列 —— 这才是最难查的那种病。"""
    return {k: v for k, v in scan_offsets(conn).items()
            if v.get("+08:00") and v.get("+00:00")}


def foreign_offsets(conn: sqlite3.Connection) -> Dict[str, Dict[str, int]]:
    """不是 +08:00 的偏移分布（含空 = 没写偏移）。"""
    bad = {}
    for k, dist in scan_offsets(conn).items():
        off = {o: n for o, n in dist.items() if o != TZ_SUFFIX}
        if off:
            bad[k] = off
    return bad


def normalize_table(conn: sqlite3.Connection, table: str, col: str,
                    dry_run: bool = False) -> int:
    """把一列里的非 +08:00 时间戳就地换算成 +08:00（**绝对时刻不变**）。

    返回改了几行。幂等：已经是 +08:00 的不动。
    """
    if col not in _table_cols(conn, table):
        return 0
    rows = conn.execute(
        'SELECT rowid, "%s" FROM "%s" WHERE "%s" IS NOT NULL AND "%s" <> \'\''
        % (col, table, col, col)).fetchall()
    n = 0
    for rowid, val in rows:
        off = offset_of(val)
        if off == TZ_SUFFIX:
            continue
        d = parse(val)
        if d is None:
            continue
        new = iso(d)
        if new == str(val):
            continue
        n += 1
        if not dry_run:
            conn.execute('UPDATE "%s" SET "%s" = ? WHERE rowid = ?' % (table, col),
                         (new, rowid))
    if n and not dry_run:
        conn.commit()
    return n


def normalize_all(conn: sqlite3.Connection, dry_run: bool = False,
                  columns=TIMESTAMP_COLUMNS) -> Dict[str, int]:
    """全库归一。返回 { '表.列': 改了几行 }（只含改过的）。"""
    changed: Dict[str, int] = {}
    for table, col in columns:
        try:
            n = normalize_table(conn, table, col, dry_run=dry_run)
        except sqlite3.Error:
            continue
        if n:
            changed["%s.%s" % (table, col)] = n
    return changed


def iter_bad(conn: sqlite3.Connection, columns=TIMESTAMP_COLUMNS
             ) -> Iterator[Tuple[str, str, str]]:
    """逐条吐出不符合规范的时间戳：(表.列, 原值, 偏移)。审计与修复都用它。"""
    for table, col in columns:
        if col not in _table_cols(conn, table):
            continue
        try:
            rows = conn.execute(
                'SELECT "%s" FROM "%s" WHERE "%s" IS NOT NULL AND "%s" <> \'\''
                % (col, table, col, col)).fetchall()
        except sqlite3.Error:
            continue
        for (v,) in rows:
            off = offset_of(v)
            if off != TZ_SUFFIX:
                yield "%s.%s" % (table, col), str(v), off


def describe(conn: sqlite3.Connection) -> str:
    """一行话：几个列合规、几个列跑偏。"""
    dist = scan_offsets(conn)
    bad = foreign_offsets(conn)
    return ("%s · 时间戳列 %d 个，其中 %d 个不是 %s：%s"
            % (TIMEFMT_VERSION, len(dist), len(bad), TZ_SUFFIX,
               "、".join(sorted(bad)) if bad else "无"))
