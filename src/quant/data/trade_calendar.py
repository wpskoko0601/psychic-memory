# -*- coding: utf-8 -*-
"""
量化系统 · 数据层地基（一）：A 股交易日历表
====================================================================
对应《个人量化交易系统落地方案》第 3.1 节「步骤 1：交易日历表」。

设计要点（与方案文档的要求一一对应）：
  1. 日历表只从数据源同步，不手工改：本模块不提供任何改单行的命令，
     同步逻辑只有一条路径 —— 适配器取数 -> UPSERT -> 重算前后交易日。
  2. 一切日期推算都查表：是否交易日、前 N 个交易日、后 N 个交易日
     全部走 trade_calendar 表，代码里没有任何「自然日减一」的推算。
  3. 数据库唯一约束兜底：主键 (exchange, cal_date) 保证同日只有一行，
     更新脚本连跑多次只是重复 UPSERT，不会增加行数。
  4. 数据源适配器化：akshare / 本地完整日历 CSV / 本地 JSON / 内置节假日规则，
     逐级回退；任何一级失败都只产生「降级提示」，不会让模块崩掉。
     注意：akshare 的接口名在方案文档里本身被标为「需自行确认」，
     故本模块不把任何单一接口名当成唯一真源（见 AKSHARE_CALENDAR_FUNCS）。

依赖：仅 Python 标准库（sqlite3 / csv / json / hashlib / argparse）。
       akshare 为可选项，装了才走网络数据源，没装自动回退。

命令行示例：
    python trade_calendar.py init
    python trade_calendar.py sync --start 2024-01-01 --end 2026-12-31
    python trade_calendar.py info 2026-10-01
    python trade_calendar.py nth 2026-10-01 3
    python trade_calendar.py prev 2026-10-08 1
    python trade_calendar.py month 2026-10
    python trade_calendar.py doctor
    python trade_calendar.py export-csv _export_trade_calendar.csv
    python trade_calendar.py export-holidays data/trade_calendar_holidays.csv
    python trade_calendar.py probe --code 000001 --date 2026-10-01
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import os
import re
import sqlite3
import sys

# ---------------------------------------------------------------------------
# 全局常量
# ---------------------------------------------------------------------------
DEFAULT_EXCHANGE = "SSE"          # 上交所日历；沪深交易日一致，北交所见接入说明
DATE_FMT = "%Y-%m-%d"
SCHEMA_FILE_NAME = "data_layer_schema.sql"
HOLIDAY_CSV_REL = os.path.join("data", "trade_calendar_holidays.csv")
LOCAL_CALENDAR_CSV_REL = os.path.join("data", "trade_calendar.csv")
LOCAL_CALENDAR_JSON_REL = os.path.join("data", "trade_calendar.json")
DEFAULT_DB_REL = os.path.join("data", "quant_data.db")

# 内置离线节假日表：只作为「无网络 + 无本地数据文件」时的兜底。
# 每段的起止日期来自交易所休市公告（与政府法定节假日安排一致），已逐条核对来源：
#   2024 年：深圳证券交易所《关于 2024 年部分节假日休市安排的通知》深证会〔2023〕409 号（2023-12-26）
#   2025 年：上海证券交易所《2025 年休市安排》（2024-12-23 发布，与深交所公告一致）
#   2026 年：深圳证券交易所《关于 2026 年部分节假日休市安排的通知》深证会〔2025〕481 号
#            （依中国证监会证监办发〔2025〕130 号，2025-12-22 沪深北交易所同步公布）
# 需要更早年份或后续年份时，请装 akshare 走网络数据源，或直接编辑
# data/trade_calendar_holidays.csv（CSV 优先于本表，见 CsvHolidayRuleAdapter）。
BUILTIN_HOLIDAY_PERIODS: tuple[tuple[str, str, str, str], ...] = (
    # (节假日名称, 起始日期含, 结束日期含, 来源)
    ("元旦",     "2023-12-30", "2024-01-01", "深证会〔2023〕409 号"),
    ("春节",     "2024-02-09", "2024-02-17", "深证会〔2023〕409 号"),
    ("清明节",   "2024-04-04", "2024-04-06", "深证会〔2023〕409 号"),
    ("劳动节",   "2024-05-01", "2024-05-05", "深证会〔2023〕409 号"),
    ("端午节",   "2024-06-10", "2024-06-10", "深证会〔2023〕409 号"),
    ("中秋节",   "2024-09-15", "2024-09-17", "深证会〔2023〕409 号"),
    ("国庆节",   "2024-10-01", "2024-10-07", "深证会〔2023〕409 号"),
    ("元旦",     "2025-01-01", "2025-01-01", "上交所 2025 年休市安排公告"),
    ("春节",     "2025-01-28", "2025-02-04", "上交所 2025 年休市安排公告"),
    ("清明节",   "2025-04-04", "2025-04-06", "上交所 2025 年休市安排公告"),
    ("劳动节",   "2025-05-01", "2025-05-05", "上交所 2025 年休市安排公告"),
    ("端午节",   "2025-05-31", "2025-06-02", "上交所 2025 年休市安排公告"),
    ("国庆节/中秋节", "2025-10-01", "2025-10-08", "上交所 2025 年休市安排公告"),
    ("元旦",     "2026-01-01", "2026-01-03", "深证会〔2025〕481 号"),
    ("春节",     "2026-02-15", "2026-02-23", "深证会〔2025〕481 号"),
    ("清明节",   "2026-04-04", "2026-04-06", "深证会〔2025〕481 号"),
    ("劳动节",   "2026-05-01", "2026-05-05", "深证会〔2025〕481 号"),
    ("端午节",   "2026-06-19", "2026-06-21", "深证会〔2025〕481 号"),
    ("中秋节",   "2026-09-25", "2026-09-27", "深证会〔2025〕481 号"),
    ("国庆节",   "2026-10-01", "2026-10-07", "深证会〔2025〕481 号"),
    # 【2026-11-27 补】2027 年：权威源（akshare / 交易所日历接口）实测只覆盖到 2026-12-31，
    #   官方安排已于 2026-11-05 公布（国办发明电〔2026〕10 号），但取数链路补不进来 ——
    #   实测 ensure_calendar 走 builtin 降级、库内 2027 仍 0 行 ⇒ 2027 年第一个交易日必然
    #   「日历缺行→停跑」。这里按官方通知逐条落表（**不是猜**：来源即国务院公告，
    #   A股休市=法定节假日+周末，历年与政府安排一致）。
    #   ⚠️ 若交易所另发《2027 年休市安排》且与本表有出入，以交易所公告为准并改这一处。
    ("元旦",     "2027-01-01", "2027-01-03", "国办发明电〔2026〕10号"),
    ("春节",     "2027-02-05", "2027-02-13", "国办发明电〔2026〕10号"),
    ("清明节",   "2027-04-03", "2027-04-05", "国办发明电〔2026〕10号"),
    ("劳动节",   "2027-05-01", "2027-05-05", "国办发明电〔2026〕10号"),
    ("端午节",   "2027-06-09", "2027-06-09", "国办发明电〔2026〕10号"),
    ("中秋节",   "2027-09-15", "2027-09-15", "国办发明电〔2026〕10号"),
    ("国庆节",   "2027-10-01", "2027-10-07", "国办发明电〔2026〕10号"),
)

# akshare 交易日历候选接口。方案文档已注明「接口名需自行确认」，
# 因此这里只登记经官方文档核实过的一个接口，其余留给使用者自行追加；
# 代码只调用「在已安装 akshare 上真实存在」的函数，不存在就明确报「可能已改名/废弃」。
# 核实来源：AKShare 1.19.1 文档「工具箱 - 交易日历」页
#   tool_trade_date_hist_sina() 无入参，返回单列 trade_date
#   文档描述的覆盖区间为 1990-12-19 起（文档示例数据止于 2025-12-31，实际覆盖以运行时为准）
AKSHARE_CALENDAR_FUNCS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("tool_trade_date_hist_sina", ("trade_date", "trade_dt", "date", "cal_date")),
    # 如需追加，例如：
    # ("trade_date_hist_sina", ("trade_date",)),
)

# 数据库里各列的含义，供 doctor / export-csv 表头使用
CALENDAR_COLUMNS = ("exchange", "cal_date", "is_open", "prev_trade_date",
                    "next_trade_date", "source", "synced_at")

# 模块内置的最小建表副本。正常情况下会优先读同目录的 data_layer_schema.sql；
# 只有该文件缺失时才用这份（内容与 SQL 文件等价，只是去掉了注释）。
EMBEDDED_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS trade_calendar (
    exchange        TEXT    NOT NULL DEFAULT 'SSE',
    cal_date        TEXT    NOT NULL,
    is_open         INTEGER NOT NULL CHECK (is_open IN (0, 1)),
    prev_trade_date TEXT,
    next_trade_date TEXT,
    source          TEXT    NOT NULL,
    synced_at       TEXT    NOT NULL,
    PRIMARY KEY (exchange, cal_date),
    CHECK (cal_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    CHECK (is_open = 0 OR (prev_trade_date IS NULL OR prev_trade_date <> cal_date)),
    CHECK (is_open = 0 OR (next_trade_date IS NULL OR next_trade_date <> cal_date))
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_trade_calendar_open_date ON trade_calendar (exchange, is_open, cal_date);
CREATE INDEX IF NOT EXISTS idx_trade_calendar_prev ON trade_calendar (exchange, prev_trade_date);
CREATE INDEX IF NOT EXISTS idx_trade_calendar_next ON trade_calendar (exchange, next_trade_date);
CREATE TABLE IF NOT EXISTS data_snapshot (
    snapshot_id     TEXT    PRIMARY KEY,
    trade_date      TEXT    NOT NULL,
    captured_at     TEXT    NOT NULL,
    source          TEXT    NOT NULL,
    item_count      INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
    row_count       INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    checksum        TEXT    NOT NULL,
    blob_root       TEXT,
    note            TEXT,
    created_at      TEXT    NOT NULL,
    UNIQUE (trade_date, captured_at),
    CHECK (trade_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    CHECK (snapshot_id GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]')
);
CREATE INDEX IF NOT EXISTS idx_data_snapshot_trade_date ON data_snapshot (trade_date, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_snapshot_checksum ON data_snapshot (trade_date, checksum);
CREATE TABLE IF NOT EXISTS snapshot_manifest (
    snapshot_id      TEXT    NOT NULL,
    item_key         TEXT    NOT NULL,
    item_type        TEXT    NOT NULL DEFAULT 'generic',
    payload_encoding TEXT    NOT NULL,
    payload          TEXT    NOT NULL,
    payload_hash     TEXT    NOT NULL,
    byte_size        INTEGER NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
    row_count        INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    source_ref       TEXT,
    created_at       TEXT    NOT NULL,
    PRIMARY KEY (snapshot_id, item_key),
    FOREIGN KEY (snapshot_id) REFERENCES data_snapshot (snapshot_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_snapshot_manifest_type ON snapshot_manifest (item_type, snapshot_id);
CREATE INDEX IF NOT EXISTS idx_snapshot_manifest_hash ON snapshot_manifest (payload_hash);
CREATE TABLE IF NOT EXISTS artifact_snapshot_link (
    artifact_id     TEXT NOT NULL,
    snapshot_id     TEXT NOT NULL,
    linked_at       TEXT NOT NULL,
    note            TEXT,
    PRIMARY KEY (artifact_id, snapshot_id),
    FOREIGN KEY (snapshot_id) REFERENCES data_snapshot (snapshot_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_artifact_link_snapshot ON artifact_snapshot_link (snapshot_id);
CREATE TABLE IF NOT EXISTS data_layer_meta (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
INSERT INTO data_layer_meta (key, value, updated_at)
VALUES ('schema_version', '1.0.0', datetime('now'))
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
"""


# ---------------------------------------------------------------------------
# 异常
# ---------------------------------------------------------------------------
class DataLayerError(Exception):
    """数据层通用异常基类。"""


class CalendarMissingError(DataLayerError):
    """交易日历表里没有这一天的记录 —— 必须先同步，不允许靠自然日推算。"""


class DataSourceError(DataLayerError):
    """所有数据源适配器都拿不到数据，附带每个适配器的失败原因。"""


# ---------------------------------------------------------------------------
# 日期工具（只做格式转换，不做交易日推算）
# ---------------------------------------------------------------------------
def module_dir() -> str:
    return os.path.dirname(os.path.abspath(__file__))


def parse_date(value) -> dt.date:
    """把 'YYYY-MM-DD' / 'YYYYMMDD' / date / datetime 统一成 date。"""
    if isinstance(value, dt.datetime):
        return value.date()
    if isinstance(value, dt.date):
        return value
    text = str(value).strip().replace("/", "-")
    if re.fullmatch(r"\d{8}", text):
        return dt.date(int(text[:4]), int(text[4:6]), int(text[6:8]))
    return dt.datetime.strptime(text[:10], DATE_FMT).date()


def fmt_date(value) -> str:
    """统一输出 'YYYY-MM-DD'。"""
    return parse_date(value).strftime(DATE_FMT)


def now_iso() -> str:
    """当前时间（+08:00，秒级，ISO8601）。

    【2026-10-26 巡检 #16】原来返回**不带偏移**的串 —— 不带偏移就无法判断是哪一
    时刻，是时区混用的源头。现在统一走 `quant.core.timefmt`。
    """
    from quant.core import timefmt as _tf
    return _tf.now_iso()


def iter_dates(start, end):
    """遍历 [start, end] 之间的每一个自然日。仅用于枚举与落库，不用于交易日推算。"""
    cur, last = parse_date(start), parse_date(end)
    if cur > last:
        raise ValueError("起始日期不能晚于结束日期：%s > %s" % (cur, last))
    while cur <= last:
        yield cur
        cur += dt.timedelta(days=1)


def month_bounds(year: int, month: int) -> tuple[str, str]:
    """返回某年某月的首日与末日（自然日边界）。"""
    first = dt.date(year, month, 1)
    last = (dt.date(year + (month == 12), month % 12 + 1, 1) - dt.timedelta(days=1))
    return first.strftime(DATE_FMT), last.strftime(DATE_FMT)


# ---------------------------------------------------------------------------
# 数据库连接与建表
# ---------------------------------------------------------------------------
def load_schema_sql(explicit_path: str | None = None) -> tuple[str, str]:
    """读取建表 SQL。

    返回 (sql, 来源说明)。优先读 data_layer_schema.sql（数据层 DDL 的权威来源），
    文件不存在时退回模块内置副本，并如实说明用的是哪一份。
    """
    candidates = []
    if explicit_path:
        candidates.append(explicit_path)
    candidates.append(os.path.join(module_dir(), SCHEMA_FILE_NAME))
    candidates.append(os.path.join(os.getcwd(), SCHEMA_FILE_NAME))
    for path in candidates:
        if path and os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as fh:
                return fh.read(), path
    return EMBEDDED_SCHEMA_SQL, "内置副本（未找到 %s）" % SCHEMA_FILE_NAME


def parse_schema_objects(sql_text: str) -> list[tuple[str, str]]:
    """从建表 SQL 文本里解析出所有表 / 索引对象名，便于自检对照。"""
    pattern = re.compile(
        r"CREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)",
        re.IGNORECASE,
    )
    kinds: dict[str, str] = {}
    for match in re.finditer(r"CREATE\s+(TABLE|INDEX|UNIQUE\s+INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)",
                             sql_text, re.IGNORECASE):
        kind = "index" if "INDEX" in match.group(1).upper() else "table"
        kinds[match.group(2)] = kind
    _ = pattern
    return sorted(kinds.items())


def connect(db_path: str | None = None) -> sqlite3.Connection:
    """打开数据库连接；父目录不存在会自动创建。"""
    path = db_path or default_db_path()
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def default_db_path() -> str:
    """默认数据库位置：<脚本目录>/data/quant_data.db。可用环境变量 QS_DB_PATH 覆盖。"""
    env = os.environ.get("QS_DB_PATH")
    if env:
        return env
    root = os.path.dirname(os.path.dirname(os.path.dirname(module_dir())))
    return os.path.join(root, DEFAULT_DB_REL)


def init_schema(conn: sqlite3.Connection, sql_path: str | None = None) -> str:
    """建表（幂等）。返回所用 SQL 的来源说明。"""
    sql, origin = load_schema_sql(sql_path)
    conn.executescript(sql)
    conn.commit()
    return origin


# ---------------------------------------------------------------------------
# 数据源适配层
# ---------------------------------------------------------------------------
class CalendarFetchResult:
    """一次日历取数的结果。"""

    def __init__(self, rows, source, coverage=None, warnings=None, degraded=False):
        self.rows: list[tuple[str, int]] = rows          # [(YYYY-MM-DD, 0/1), ...]
        self.source: str = source                        # 写入 source 列的标识
        self.coverage: tuple[str, str] | None = coverage  # 该数据源声称能覆盖的区间
        self.warnings: list[str] = list(warnings or [])
        self.degraded: bool = degraded                    # 是否属于降级路径

    def __repr__(self):
        return "<CalendarFetchResult source=%s rows=%d degraded=%s>" % (
            self.source, len(self.rows), self.degraded)


class CalendarAdapter:
    """日历数据源适配器基类。

    子类只需实现 available() 与 fetch()；任何内部异常都应在子类里转成
    带说明的失败信息，不要向外抛，以免一个数据源把整条链路带崩。
    """

    name = "base"
    display = "未命名数据源"
    priority = 99

    def available(self) -> tuple[bool, str]:
        return False, "未实现"

    def fetch(self, start: str, end: str) -> CalendarFetchResult:
        raise NotImplementedError


class AkshareCalendarAdapter(CalendarAdapter):
    """akshare 在线交易日历（首选数据源，可选依赖）。"""

    name = "akshare"
    display = "akshare 在线交易日历"
    priority = 10

    def __init__(self, funcs=None):
        self.funcs = tuple(funcs or AKSHARE_CALENDAR_FUNCS)

    def available(self) -> tuple[bool, str]:
        try:
            import akshare  # noqa: F401
        except Exception as exc:  # noqa: BLE001
            return False, "未安装 akshare（%s: %s）" % (type(exc).__name__, exc)
        return True, "已安装 akshare"

    @staticmethod
    def _extract_dates(df, columns) -> list[str]:
        """从 DataFrame / list / dict 里尽力取出日期列。"""
        values = None
        if hasattr(df, "columns"):
            for col in columns:
                if col in list(df.columns):
                    values = list(df[col])
                    break
            else:
                cols = list(df.columns)
                if len(cols) == 1:
                    values = list(df[cols[0]])
        elif isinstance(df, dict):
            for col in columns:
                if col in df:
                    values = list(df[col])
                    break
        elif isinstance(df, (list, tuple)):
            values = list(df)
        if values is None:
            return []
        out = []
        for item in values:
            text = str(item).strip()
            match = re.match(r"(\d{4})[-/]?(\d{2})[-/]?(\d{2})", text)
            if match:
                out.append("%s-%s-%s" % match.groups())
        return sorted(set(out))

    def fetch(self, start: str, end: str) -> CalendarFetchResult:
        import akshare as ak  # 由 available() 保证可导入

        warnings: list[str] = []
        for func_name, columns in self.funcs:
            func = getattr(ak, func_name, None)
            if func is None:
                warnings.append(
                    "akshare.%s 在当前安装版本里不存在（可能已改名或废弃），请自行确认接口名；"
                    "不要把该接口名当成唯一真源。" % func_name)
                continue
            try:
                df = func()
            except Exception as exc:  # noqa: BLE001
                warnings.append("调用 akshare.%s() 失败：%s: %s" % (func_name, type(exc).__name__, exc))
                continue
            dates = self._extract_dates(df, columns)
            if not dates:
                warnings.append("akshare.%s() 返回成功但解析不出日期列（候选列名：%s）"
                                % (func_name, "/".join(columns)))
                continue
            coverage = (dates[0], dates[-1])
            if coverage[0] > start or coverage[1] < end:
                warnings.append(
                    "akshare.%s() 实际覆盖 %s ~ %s，未覆盖请求区间 %s ~ %s 的全部日期；"
                    "未覆盖部分已跳过（不会用自然日猜测补洞）。"
                    % (func_name, coverage[0], coverage[1], start, end))
            open_dates = set(dates)
            rows = []
            for day in iter_dates(start, end):
                text = day.strftime(DATE_FMT)
                if not (coverage[0] <= text <= coverage[1]):
                    continue
                rows.append((text, 1 if text in open_dates else 0))
            if not rows:
                warnings.append("akshare.%s() 没有落在请求区间内的数据。" % func_name)
                continue
            return CalendarFetchResult(
                rows=rows,
                source="akshare:%s" % func_name,
                coverage=coverage,
                warnings=warnings,
                degraded=False,
            )
        return CalendarFetchResult(rows=[], source="akshare", warnings=warnings, degraded=True)


class CsvCalendarAdapter(CalendarAdapter):
    """本地完整交易日历 CSV：data/trade_calendar.csv。

    表头要求：date（或 trade_date / 日期）、is_open（或 isopen / 是否交易日，1/0）。
    只给交易日行也可以（is_open 缺省按 1 处理）。
    """

    name = "local-csv"
    display = "本地完整日历 CSV"
    priority = 20

    def __init__(self, path: str | None = None):
        self.path = path or os.path.join(module_dir(), LOCAL_CALENDAR_CSV_REL)

    def available(self) -> tuple[bool, str]:
        if os.path.isfile(self.path):
            return True, "找到 %s" % self.path
        return False, "未找到 %s" % self.path

    def fetch(self, start: str, end: str) -> CalendarFetchResult:
        warnings: list[str] = []
        open_dates: set[str] = set()
        all_dates: set[str] = set()
        has_flag = False
        with open(self.path, "r", encoding="utf-8-sig", newline="") as fh:
            for row in csv.DictReader(fh):
                keys = {k.strip().lower(): (v or "").strip() for k, v in row.items() if k}
                raw = (keys.get("date") or keys.get("trade_date") or keys.get("cal_date")
                       or keys.get("日期") or "")
                if not raw:
                    continue
                try:
                    day = fmt_date(raw)
                except Exception:  # noqa: BLE001
                    continue
                all_dates.add(day)
                flag = keys.get("is_open") or keys.get("isopen") or keys.get("是否交易日")
                if flag in (None, ""):
                    open_dates.add(day)
                else:
                    has_flag = True
                    if flag in ("1", "true", "True", "是", "Y", "y"):
                        open_dates.add(day)
        if not all_dates:
            return CalendarFetchResult([], "local-csv:" + self.path,
                                       warnings=["CSV 里读不到任何有效日期，请检查表头与格式。"],
                                       degraded=True)
        lo, hi = min(all_dates), max(all_dates)
        if lo > start or hi < end:
            warnings.append("本地 CSV 覆盖 %s ~ %s，未覆盖请求区间 %s ~ %s；未覆盖部分已跳过。"
                            % (lo, hi, start, end))
        rows = []
        for day in iter_dates(start, end):
            text = day.strftime(DATE_FMT)
            if not (lo <= text <= hi):
                continue
            if has_flag:
                rows.append((text, 1 if text in open_dates else 0))
            else:
                # CSV 只列了交易日：区间内的其余日期按非交易日处理，但不越过 CSV 覆盖范围
                rows.append((text, 1 if text in open_dates else 0))
        return CalendarFetchResult(rows, "local-csv:" + self.path,
                                   coverage=(lo, hi), warnings=warnings, degraded=False)


class JsonCalendarAdapter(CalendarAdapter):
    """本地交易日历 JSON：data/trade_calendar.json。

    支持两种结构：
      ["2026-10-08", "2026-10-09"]                       （交易日列表）
      [{"date": "2026-10-08", "is_open": 1}, ...]         （带标记的列表）
    """

    name = "local-json"
    display = "本地完整日历 JSON"
    priority = 25

    def __init__(self, path: str | None = None):
        self.path = path or os.path.join(module_dir(), LOCAL_CALENDAR_JSON_REL)

    def available(self) -> tuple[bool, str]:
        if os.path.isfile(self.path):
            return True, "找到 %s" % self.path
        return False, "未找到 %s" % self.path

    def fetch(self, start: str, end: str) -> CalendarFetchResult:
        with open(self.path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        open_dates: set[str] = set()
        all_dates: set[str] = set()
        flagged = False
        items = data.get("dates", data) if isinstance(data, dict) else data
        if not isinstance(items, list):
            return CalendarFetchResult([], "local-json:" + self.path,
                                       warnings=["JSON 结构无法识别，应为列表。"], degraded=True)
        for item in items:
            if isinstance(item, dict):
                raw = item.get("date") or item.get("trade_date") or item.get("cal_date")
                flag = item.get("is_open", 1)
                if raw is None:
                    continue
                day = fmt_date(raw)
                all_dates.add(day)
                if int(flag) == 1:
                    open_dates.add(day)
                if "is_open" in item:
                    flagged = True
            else:
                day = fmt_date(item)
                all_dates.add(day)
                open_dates.add(day)
        if not all_dates:
            return CalendarFetchResult([], "local-json:" + self.path,
                                       warnings=["JSON 里读不到任何有效日期。"], degraded=True)
        lo, hi = min(all_dates), max(all_dates)
        warnings = []
        if lo > start or hi < end:
            warnings.append("本地 JSON 覆盖 %s ~ %s，未覆盖请求区间 %s ~ %s；未覆盖部分已跳过。"
                            % (lo, hi, start, end))
        rows = [("%s" % d.strftime(DATE_FMT), 1 if d.strftime(DATE_FMT) in open_dates else 0)
                for d in iter_dates(start, end) if lo <= d.strftime(DATE_FMT) <= hi]
        _ = flagged
        return CalendarFetchResult(rows, "local-json:" + self.path,
                                   coverage=(lo, hi), warnings=warnings, degraded=False)


class CsvHolidayRuleAdapter(CalendarAdapter):
    """离线兜底：内置/CSV 节假日表 + 工作日规则。

    规则本身只有一条：工作日（周一至周五）且不在休市清单里 => 交易日。
    这不是「真实数据源」，只用于无网络又没本地日历文件时把系统跑通；
    一旦 akshare 或本地完整日历可用，请优先用它们（本适配器会如实标记 degraded=True）。
    """

    name = "builtin-holiday-rule"
    display = "离线兜底（节假日清单 + 工作日规则）"
    priority = 90

    def __init__(self, holiday_csv: str | None = None,
                 periods=BUILTIN_HOLIDAY_PERIODS):
        self.holiday_csv = holiday_csv or os.path.join(module_dir(), HOLIDAY_CSV_REL)
        self.periods = tuple(periods)

    def available(self) -> tuple[bool, str]:
        if os.path.isfile(self.holiday_csv):
            return True, "使用 %s + 内置兜底表" % self.holiday_csv
        return True, "使用内置节假日表（未找到 %s）" % self.holiday_csv

    def load_closed_dates(self) -> tuple[dict[str, str], list[str], list[str]]:
        """返回 ({日期: 节假日名}, 数据来源说明, 覆盖年份列表)。"""
        closed: dict[str, str] = {}
        sources: list[str] = []
        years: set[int] = set()
        for name, start, end, src in self.periods:
            for day in iter_dates(start, end):
                text = day.strftime(DATE_FMT)
                closed[text] = name
                years.add(day.year)
        sources.append("内置节假日表（%d 段，来源见 trade_calendar.py 注释）" % len(self.periods))
        if os.path.isfile(self.holiday_csv):
            with open(self.holiday_csv, "r", encoding="utf-8-sig", newline="") as fh:
                count = 0
                for row in csv.DictReader(fh):
                    keys = {k.strip().lower(): (v or "").strip() for k, v in row.items() if k}
                    raw = keys.get("date") or keys.get("cal_date") or keys.get("日期") or ""
                    if not raw:
                        continue
                    try:
                        day = parse_date(raw)
                    except Exception:  # noqa: BLE001
                        continue
                    closed[day.strftime(DATE_FMT)] = keys.get("holiday") or keys.get("name") or "休市"
                    years.add(day.year)
                    count += 1
                sources.append("本地节假日 CSV %s（%d 行，优先于内置表）" % (self.holiday_csv, count))
        return closed, sources, sorted(years)

    def fetch(self, start: str, end: str) -> CalendarFetchResult:
        closed, sources, years = self.load_closed_dates()
        if not years:
            return CalendarFetchResult([], "builtin-holiday-rule",
                                       warnings=["离线节假日表为空，无法兜底。"], degraded=True)
        lo, hi = "%d-01-01" % min(years), "%d-12-31" % max(years)
        warnings = [
            "当前走的是离线兜底路径，不是真实行情数据源；已知覆盖 %s ~ %s。" % (lo, hi),
            "如需更早/更晚年份或权威同步，请安装 akshare 走网络数据源，"
            "或把完整日历导出成 data/trade_calendar.csv。",
        ]
        if start < lo or end > hi:
            warnings.append(
                "请求区间 %s ~ %s 超出已知覆盖 %s ~ %s；超出部分已跳过 —— 离线兜底不会用"
                "「工作日规则」去猜未来的节假日安排（否则会把春节、国庆错判成交易日）。"
                % (start, end, lo, hi))
        rows = []
        for day in iter_dates(start, end):
            text = day.strftime(DATE_FMT)
            if not (lo <= text <= hi):
                continue
            is_open = 0 if day.weekday() >= 5 or text in closed else 1
            rows.append((text, is_open))
        if not rows:
            warnings.append("请求区间与已知覆盖区间没有交集，离线兜底拒绝生成任何日期。")
            return CalendarFetchResult([], "builtin-holiday-rule", coverage=(lo, hi),
                                       warnings=warnings, degraded=True)
        return CalendarFetchResult(
            rows, "builtin-holiday-rule", coverage=(lo, hi),
            warnings=warnings + ["数据来源：" + "；".join(sources)], degraded=True)


def build_adapters(prefer: str | None = None) -> list[CalendarAdapter]:
    """按优先级构建适配器列表。"""
    adapters: list[CalendarAdapter] = [
        AkshareCalendarAdapter(),
        CsvCalendarAdapter(),
        JsonCalendarAdapter(),
        CsvHolidayRuleAdapter(),
    ]
    if prefer:
        key = prefer.strip().lower()
        alias = {
            "auto": None,
            "akshare": "akshare",
            "csv": "local-csv",
            "local-csv": "local-csv",
            "json": "local-json",
            "local-json": "local-json",
            "builtin": "builtin-holiday-rule",
            "offline": "builtin-holiday-rule",
        }
        if key not in alias:
            raise ValueError("未知的数据源偏好：%s（可选 auto/akshare/csv/json/builtin）" % prefer)
        target = alias[key]
        if target:
            chosen = [a for a in adapters if a.name == target]
            if not chosen:
                raise ValueError("数据源 %s 不可用" % prefer)
            return chosen
    return adapters


def fetch_calendar(start: str, end: str, prefer: str | None = None,
                   verbose: bool = True,
                   adapter: "CalendarAdapter | None" = None) -> CalendarFetchResult:
    """按优先级依次尝试适配器，返回第一个成功的结果。

    传入 adapter 时只用这一个适配器（便于测试与固定数据源）；
    否则按 akshare -> 本地完整日历 CSV -> 本地 JSON -> 离线兜底 的顺序回退。

    全部失败时抛 DataSourceError，并把每个适配器的失败原因一并带出，
    这样「为什么没数据」是明确的，而不是一个笼统的报错。
    """
    reasons: list[str] = []
    candidates = [adapter] if adapter is not None else build_adapters(prefer)
    for adapter in candidates:
        ok, why = adapter.available()
        if not ok:
            reasons.append("[%s] 不可用：%s" % (adapter.name, why))
            if verbose:
                print("  · 跳过 %s：%s" % (adapter.display, why))
            continue
        try:
            result = adapter.fetch(start, end)
        except Exception as exc:  # noqa: BLE001
            reasons.append("[%s] 取数异常：%s: %s" % (adapter.name, type(exc).__name__, exc))
            if verbose:
                print("  · %s 取数异常：%s: %s" % (adapter.display, type(exc).__name__, exc))
            continue
        if result.rows:
            return result
        reasons.append("[%s] 未返回可用数据：%s" % (adapter.name, "；".join(result.warnings) or "无明细"))
        if verbose:
            print("  · %s 未返回可用数据" % adapter.display)
    raise DataSourceError(
        "所有交易日历数据源都拿不到数据。\n  - " + "\n  - ".join(reasons) +
        "\n建议：① 检查网络；② 安装可选依赖 akshare（pip install akshare）；"
        "③ 或准备本地文件 data/trade_calendar.csv（date,is_open）。")


# ---------------------------------------------------------------------------
# 同步与重算
# ---------------------------------------------------------------------------
class SyncReport:
    def __init__(self, start, end, source, degraded, inserted, coverage, warnings, total_rows):
        self.start = start
        self.end = end
        self.source = source
        self.degraded = degraded
        self.inserted = inserted          # 本次写入/更新的行数
        self.coverage = coverage
        self.warnings = warnings
        self.total_rows = total_rows      # 同步后该交易所的总行数

    def brief(self) -> str:
        return ("同步区间 %s ~ %s；数据源 %s%s；写入 %d 行；表内共 %d 行"
                % (self.start, self.end, self.source,
                   "（降级路径）" if self.degraded else "",
                   self.inserted, self.total_rows))


def fill_missing(conn: sqlite3.Connection, start, end, prefer: str = "builtin",
                 exchange: str = DEFAULT_EXCHANGE, verbose: bool = True,
                 adapter: "CalendarAdapter | None" = None) -> SyncReport:
    """只补「表里还没有的日期」，不覆盖已有行。

    典型场景：在线数据源的覆盖区间到头了（例如交易日历只到上一年年底），
    用它同步会把已有行一并改写、甚至留下尾部空洞。这里只写缺失的日期，
    并在 source 列标注成「<适配器>（补洞）」，让人一眼看出哪些行是兜底补的。
    """
    start_s, end_s = fmt_date(start), fmt_date(end)
    present = {r["cal_date"] for r in conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE exchange = ? AND cal_date BETWEEN ? AND ?",
        (exchange, start_s, end_s))}
    result = fetch_calendar(start_s, end_s, prefer=prefer, verbose=verbose, adapter=adapter)
    payload = [(exchange, day, flag, "%s（补洞）" % result.source, now_iso())
               for day, flag in result.rows if day not in present]
    if payload:
        with conn:
            conn.executemany(
                """
                INSERT INTO trade_calendar (exchange, cal_date, is_open, source, synced_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (exchange, cal_date) DO NOTHING
                """,
                payload)
        recompute_links(conn, exchange=exchange)
    total = conn.execute(
        "SELECT COUNT(*) AS c FROM trade_calendar WHERE exchange = ?", (exchange,)).fetchone()["c"]
    report = SyncReport(start_s, end_s, "%s（补洞）" % result.source, result.degraded,
                        len(payload), result.coverage,
                        result.warnings + ["本次只补 %d 个缺失日期，已有一行未改动。" % len(payload)],
                        total)
    if verbose:
        print("  → 补洞完成：%s" % report.brief())
    return report


def sync_calendar(conn: sqlite3.Connection, start, end, prefer: str | None = None,
                  exchange: str = DEFAULT_EXCHANGE, verbose: bool = True,
                  adapter: "CalendarAdapter | None" = None) -> SyncReport:
    """从数据源同步交易日历到 trade_calendar 表（幂等）。

    幂等性由数据库唯一键 (exchange, cal_date) 兜底：连跑两次，第二次只是把同样的行
    UPSERT 覆盖一遍，全表行数不变。
    """
    start_s, end_s = fmt_date(start), fmt_date(end)
    if verbose:
        print("开始同步交易日历：%s ~ %s" % (start_s, end_s))
    result = fetch_calendar(start_s, end_s, prefer=prefer, verbose=verbose, adapter=adapter)
    if not result.rows:
        raise DataSourceError("适配器 %s 未返回任何数据行。" % result.source)

    synced_at = now_iso()
    payload = [(exchange, day, flag, result.source, synced_at) for day, flag in result.rows]
    with conn:  # 单事务：要么全部写入，要么全部回滚
        conn.executemany(
            """
            INSERT INTO trade_calendar (exchange, cal_date, is_open, source, synced_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (exchange, cal_date) DO UPDATE SET
                is_open   = excluded.is_open,
                source    = excluded.source,
                synced_at = excluded.synced_at
            """,
            payload,
        )
    recomputed = recompute_links(conn, exchange=exchange)
    total = conn.execute(
        "SELECT COUNT(*) AS c FROM trade_calendar WHERE exchange = ?", (exchange,)).fetchone()["c"]
    report = SyncReport(start_s, end_s, result.source, result.degraded, len(payload),
                        result.coverage, result.warnings, total)
    if verbose:
        print("  → %s" % report.brief())
        print("  → 已重算前/后交易日链接，本次影响 %d 行" % recomputed)
        for item in report.warnings:
            print("  ! %s" % item)
    return report


def recompute_links(conn: sqlite3.Connection, exchange: str = DEFAULT_EXCHANGE) -> int:
    """按当前表内容重算每一行的 prev_trade_date / next_trade_date。

    全量重算而不是只算新同步的区间，这样跨区间的边界（例如只补同步了 2026 年）
    也不会留下断链。纯表内计算，不做任何自然日推算。
    """
    rows = conn.execute(
        "SELECT cal_date, is_open FROM trade_calendar WHERE exchange = ? ORDER BY cal_date",
        (exchange,)).fetchall()
    if not rows:
        return 0
    open_dates = [r["cal_date"] for r in rows if r["is_open"] == 1]
    prev_map: dict[str, str | None] = {}
    next_map: dict[str, str | None] = {}
    idx = 0
    for row in rows:
        day = row["cal_date"]
        while idx < len(open_dates) and open_dates[idx] <= day:
            idx += 1
        prev_map[day] = None if idx == 0 else open_dates[idx - 1]
        next_map[day] = None if idx >= len(open_dates) else open_dates[idx]
        # 当天本身是交易日时，prev/next 指向前后相邻交易日（不含自己）
        if row["is_open"] == 1:
            pos = open_dates.index(day) if day in open_dates else -1
            if pos >= 0:
                prev_map[day] = None if pos == 0 else open_dates[pos - 1]
                next_map[day] = None if pos + 1 >= len(open_dates) else open_dates[pos + 1]
    updates = [(prev_map[r["cal_date"]], next_map[r["cal_date"]], exchange, r["cal_date"]) for r in rows]
    with conn:
        conn.executemany(
            "UPDATE trade_calendar SET prev_trade_date = ?, next_trade_date = ? "
            "WHERE exchange = ? AND cal_date = ?",
            updates,
        )
    return len(updates)


# ---------------------------------------------------------------------------
# 查询接口（所有日期问答都走这三组函数）
# ---------------------------------------------------------------------------
def _row(conn: sqlite3.Connection, day: str, exchange: str) -> sqlite3.Row:
    row = conn.execute(
        "SELECT * FROM trade_calendar WHERE exchange = ? AND cal_date = ?",
        (exchange, day)).fetchone()
    if row is None:
        raise CalendarMissingError(
            "交易日历表里没有 %s 这一天的记录（交易所 %s）。请先同步，例如：\n"
            "  python trade_calendar.py sync --start %s-01-01 --end %s-12-31"
            % (day, exchange, day[:4], day[:4]))
    return row


def trade_date_info(conn: sqlite3.Connection, day, exchange: str = DEFAULT_EXCHANGE) -> dict:
    """返回某一天的完整日历信息。"""
    text = fmt_date(day)
    row = _row(conn, text, exchange)
    return {
        "cal_date": row["cal_date"],
        "is_open": bool(row["is_open"]),
        "prev_trade_date": row["prev_trade_date"],
        "next_trade_date": row["next_trade_date"],
        "source": row["source"],
        "synced_at": row["synced_at"],
        "exchange": row["exchange"],
    }


# ---------------------------------------------------------------------------
# 降级查询（2026-11-16）：日历续期没跟上时，主链不能整条断掉
# ---------------------------------------------------------------------------
# 背景：`trade_calendar` 只覆盖到 2026-12-31，而 orchestrator 的检查线已推到
# 2027-01-11。严格版 trade_date_info 对缺行日**抛 CalendarMissingError**，
# 这是给自检/验收用的（缺行就该红）；但 daily_snapshot 每天都调它，
# 一缺行就把「版本化、可回查、可复现」这条主线整条打成 FAIL ——
# 一个 P2 的等待态，把一个 P0 的核心承诺打断了。
#
# 所以这里加一套**同名带 safe 后缀**的降级接口：
#   · 严格版一个字不动，自检继续靠它抓缺行、继续告警；
#   · 降级版**不抛异常、不推算自然日**，只承认表里真有的行，
#     缺行时返回 degraded=True + 一句如实的说明，交给上层决定怎么办。
# 红线没破：没有「自然日 +1」、没有拿工作日规则猜假日、没有手补，
# 降级取到的每一行都来自表内真实记录。
# ---------------------------------------------------------------------------
def latest_trade_date_in_table(conn: sqlite3.Connection,
                               exchange: str = DEFAULT_EXCHANGE) -> str | None:
    """返回表里实际存在的 cal_date 最大的那一行（不限 is_open）。

    用于降级取值：日历缺了未来的行时，「今天该用哪份数据」退到表里最近的真行。
    返回 None 表示表是空的（那就真的无从降级）。
    """
    row = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE exchange = ? "
        "ORDER BY cal_date DESC LIMIT 1", (exchange,)).fetchone()
    return row["cal_date"] if row else None


def trade_date_info_safe(conn: sqlite3.Connection, day,
                         exchange: str = DEFAULT_EXCHANGE) -> dict:
    """带降级的交易日查询：返回值结构与 trade_date_info 一致，并多两个键。

    - 表里有这一行  → 与 trade_date_info 完全一致，degraded=False, calendar_note=None
    - 表里缺这一行  → **不抛异常**，返回 degraded=True + calendar_note 说明，
      并给出 degraded_cal_date（表内最近交易日，可能为 None）供上层降级。
    """
    text = fmt_date(day)
    row = conn.execute(
        "SELECT * FROM trade_calendar WHERE exchange = ? AND cal_date = ?",
        (exchange, text)).fetchone()
    if row is None:
        latest = latest_trade_date_in_table(conn, exchange)
        return {
            "cal_date": text,
            "is_open": False,
            "prev_trade_date": None,
            "next_trade_date": None,
            "source": "missing",
            "synced_at": None,
            "exchange": exchange,
            "degraded": True,
            "degraded_cal_date": latest,
            "calendar_note": "日历表缺 %s 这一行（续期未跟上），"
                             "降级到表内最近交易日 %s" % (text, latest or "（表为空，无从降级）"),
        }
    return {
        "cal_date": row["cal_date"],
        "is_open": bool(row["is_open"]),
        "prev_trade_date": row["prev_trade_date"],
        "next_trade_date": row["next_trade_date"],
        "source": row["source"],
        "synced_at": row["synced_at"],
        "exchange": row["exchange"],
        "degraded": False,
        "degraded_cal_date": None,
        "calendar_note": None,
    }


def is_trade_date_safe(conn: sqlite3.Connection, day,
                       exchange: str = DEFAULT_EXCHANGE) -> dict:
    """降级版「是不是交易日」：返回 {ok, degraded, note, cal_date}。"""
    info = trade_date_info_safe(conn, day, exchange)
    return {"ok": info["is_open"], "degraded": info["degraded"],
            "note": info["calendar_note"], "cal_date": info["cal_date"],
            "degraded_cal_date": info["degraded_cal_date"]}


def resolve_trade_date_safe(conn: sqlite3.Connection, day,
                            exchange: str = DEFAULT_EXCHANGE) -> str:
    """降级版「把自然日折算成交易日」：缺行时退回表内最近交易日，不抛异常。

    严格版 resolve_trade_date 在日历表完全为空时仍会抛异常（那是真故障），
    本函数只在「表里有东西、只是缺未来行」时降级，表空时照抛。
    """
    info = trade_date_info_safe(conn, day, exchange)
    if info["is_open"]:
        return info["cal_date"]
    if info["prev_trade_date"]:
        return info["prev_trade_date"]
    if info["degraded_cal_date"]:
        return info["degraded_cal_date"]
    raise CalendarMissingError("日历表里没有任何交易日，无法折算 %s。" % info["cal_date"])


def is_trade_date(conn: sqlite3.Connection, day, exchange: str = DEFAULT_EXCHANGE) -> bool:
    """判断某一天是否交易日（唯一口径：查表）。"""
    return bool(_row(conn, fmt_date(day), exchange)["is_open"])


def next_trade_date(conn: sqlite3.Connection, day, n: int = 1,
                    exchange: str = DEFAULT_EXCHANGE) -> str | None:
    """从某天往后数第 n 个交易日（沿表内的 next 链接逐跳前进，不推算自然日）。

    n=1 表示「下一个交易日」；起始日当天是交易日时不含当天。
    """
    if n < 1:
        raise ValueError("n 必须 >= 1")
    cur = fmt_date(day)
    _row(conn, cur, exchange)  # 触发缺失检查
    for _ in range(n):
        nxt = _row(conn, cur, exchange)["next_trade_date"]
        if nxt is None:
            return None
        cur = nxt
    return cur


def prev_trade_date(conn: sqlite3.Connection, day, n: int = 1,
                    exchange: str = DEFAULT_EXCHANGE) -> str | None:
    """从某天往前数第 n 个交易日。"""
    if n < 1:
        raise ValueError("n 必须 >= 1")
    cur = fmt_date(day)
    _row(conn, cur, exchange)
    for _ in range(n):
        prv = _row(conn, cur, exchange)["prev_trade_date"]
        if prv is None:
            return None
        cur = prv
    return cur


def resolve_trade_date(conn: sqlite3.Connection, day, exchange: str = DEFAULT_EXCHANGE) -> str:
    """把任意自然日折算成「当天或之前最近的一个交易日」。

    这是给上层「今天该用哪份数据」用的入口，杜绝调用方自己写日期加减。
    """
    info = trade_date_info(conn, day, exchange)
    if info["is_open"]:
        return info["cal_date"]
    if info["prev_trade_date"]:
        return info["prev_trade_date"]
    raise CalendarMissingError("日历表里 %s 之前没有任何交易日，无法折算。" % info["cal_date"])


def trade_days_between(conn: sqlite3.Connection, start, end,
                       exchange: str = DEFAULT_EXCHANGE) -> list[str]:
    """列出区间内的所有交易日（含首尾）。"""
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE exchange = ? AND is_open = 1 "
        "AND cal_date BETWEEN ? AND ? ORDER BY cal_date",
        (exchange, fmt_date(start), fmt_date(end))).fetchall()
    return [r["cal_date"] for r in rows]


def month_completeness(conn: sqlite3.Connection, year: int, month: int,
                       exchange: str = DEFAULT_EXCHANGE) -> dict:
    """检查某个月的自然日是否逐日都有记录（「缺失交易日为 0」的判据在这里）。

    只要自然日行齐全，就不可能漏掉交易日；另外单独回报该月交易日天数，便于人工对数。
    """
    first, last = month_bounds(year, month)
    rows = conn.execute(
        "SELECT cal_date, is_open FROM trade_calendar WHERE exchange = ? "
        "AND cal_date BETWEEN ? AND ? ORDER BY cal_date",
        (exchange, first, last)).fetchall()
    present = {r["cal_date"] for r in rows}
    missing = [d.strftime(DATE_FMT) for d in iter_dates(first, last) if d.strftime(DATE_FMT) not in present]
    open_days = [r["cal_date"] for r in rows if r["is_open"] == 1]
    return {
        "month": "%04d-%02d" % (year, month),
        "first": first,
        "last": last,
        "expected_days": len(list(iter_dates(first, last))),
        "present_days": len(present),
        "missing_days": missing,
        "open_days": open_days,
        "open_count": len(open_days),
    }


def calendar_fingerprint(conn: sqlite3.Connection, exchange: str = DEFAULT_EXCHANGE) -> str:
    """整表内容指纹：用于「连跑两次表内容不变」的幂等性验证（忽略 synced_at）。"""
    import hashlib
    digest = hashlib.sha256()
    rows = conn.execute(
        "SELECT cal_date, is_open, IFNULL(prev_trade_date, ''), IFNULL(next_trade_date, '') "
        "FROM trade_calendar WHERE exchange = ? ORDER BY cal_date", (exchange,))
    count = 0
    for cal_date, is_open, prev_d, next_d in rows:
        digest.update(("%s|%d|%s|%s\n" % (cal_date, is_open, prev_d, next_d)).encode("utf-8"))
        count += 1
    return "sha256:%s|rows=%d" % (digest.hexdigest()[:16], count)


def verify_integrity(conn: sqlite3.Connection, start=None, end=None,
                     exchange: str = DEFAULT_EXCHANGE) -> list[str]:
    """日历表自洽性检查，返回问题清单（空列表 = 全部通过）。"""
    issues: list[str] = []
    rows = conn.execute(
        "SELECT * FROM trade_calendar WHERE exchange = ? ORDER BY cal_date", (exchange,)).fetchall()
    if not rows:
        return ["table_empty"]
    by_date = {r["cal_date"]: r for r in rows}
    open_list = [r["cal_date"] for r in rows if r["is_open"] == 1]
    first_open = open_list[0] if open_list else None
    last_open = open_list[-1] if open_list else None
    for row in rows:
        day = row["cal_date"]
        if start and not (fmt_date(start) <= day <= fmt_date(end)):
            continue
        if row["is_open"] == 1:
            if row["next_trade_date"] is None and day != last_open:
                issues.append("%s 是交易日，但后面还有交易日却缺 next_trade_date" % day)
            if row["prev_trade_date"] is None and day != first_open:
                issues.append("%s 是交易日，但前面还有交易日却缺 prev_trade_date" % day)
            nxt = row["next_trade_date"]
            if nxt is not None:
                if nxt not in by_date:
                    issues.append("%s 的 next_trade_date=%s 不在表内" % (day, nxt))
                elif by_date[nxt]["prev_trade_date"] != day:
                    issues.append("%s.next=%s 但 %s.prev=%s，链接不对称"
                                  % (day, nxt, nxt, by_date[nxt]["prev_trade_date"]))
                elif nxt <= day:
                    issues.append("%s 的 next_trade_date=%s 没有递增" % (day, nxt))
            prv = row["prev_trade_date"]
            if prv is not None:
                if prv not in by_date:
                    issues.append("%s 的 prev_trade_date=%s 不在表内" % (day, prv))
                elif by_date[prv]["next_trade_date"] != day:
                    issues.append("%s.prev=%s 但 %s.next=%s，链接不对称"
                                  % (day, prv, prv, by_date[prv]["next_trade_date"]))
                elif prv >= day:
                    issues.append("%s 的 prev_trade_date=%s 没有递减" % (day, prv))
    return issues


# ---------------------------------------------------------------------------
# 供上层复用的便捷入口
# ---------------------------------------------------------------------------
def ensure_ready(db_path: str | None = None, start: str | None = None,
                 end: str | None = None) -> sqlite3.Connection:
    """打开数据库、建表、并在缺数据时自动同步（幂等，可反复调用）。"""
    conn = connect(db_path)
    init_schema(conn)
    row = conn.execute("SELECT COUNT(*) AS c FROM trade_calendar").fetchone()
    if row["c"] == 0:
        today = dt.date.today()
        sync_calendar(conn, start or "%d-01-01" % (today.year - 1),
                      end or "%d-12-31" % (today.year + 1), verbose=False)
    return conn


def export_calendar_csv(conn: sqlite3.Connection, path: str, exchange: str = DEFAULT_EXCHANGE) -> int:
    rows = conn.execute(
        "SELECT %s FROM trade_calendar WHERE exchange = ? ORDER BY cal_date"
        % ", ".join(CALENDAR_COLUMNS), (exchange,)).fetchall()
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(list(CALENDAR_COLUMNS))
        writer.writerows([tuple(r) for r in rows])
    return len(rows)


def export_holiday_csv(path: str, periods=BUILTIN_HOLIDAY_PERIODS) -> int:
    """把内置节假日表导出成可人工维护的 CSV（离线兜底数据源）。"""
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    count = 0
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(["date", "holiday", "source"])
        for name, start, end, src in periods:
            for day in iter_dates(start, end):
                writer.writerow([day.strftime(DATE_FMT), name, src])
                count += 1
    return count


def probe_trade_date_via_hist(code: str, day, adjust: str = "") -> dict:
    """用 akshare 的个股日线接口反查「某天到底有没有成交」，作为日历的交叉校验。

    归属：方案文档提到的 stock_zh_a_hist（参数与返回字段见
    https://akshare.akfamily.xyz/data/stock/stock.html ，接口名同样需自行确认）。
    只有装了 akshare 才能用；否则如实返回不可用，不猜。
    """
    target = fmt_date(day)
    try:
        import akshare as ak
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "reason": "未安装 akshare（%s: %s），无法在线反查" % (type(exc).__name__, exc)}
    func = getattr(ak, "stock_zh_a_hist", None)
    if func is None:
        return {"ok": False, "reason": "akshare 当前版本没有 stock_zh_a_hist，接口名需自行确认"}
    try:
        df = func(symbol=code, period="daily", start_date=target.replace("-", ""),
                  end_date=target.replace("-", ""), adjust=adjust)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "reason": "调用 akshare.stock_zh_a_hist 失败：%s: %s"
                                       % (type(exc).__name__, exc)}
    try:
        dates = [str(v)[:10] for v in list(df["日期"])] if hasattr(df, "columns") else []
    except Exception:  # noqa: BLE001
        dates = []
    return {"ok": True, "date": target, "symbol": code,
            "has_bar": target in dates, "rows": len(dates)}


# ---------------------------------------------------------------------------
# 命令行
# ---------------------------------------------------------------------------
def _print_info(info: dict) -> None:
    flag = "是交易日（开市）" if info["is_open"] else "非交易日（休市）"
    print("%s：%s" % (info["cal_date"], flag))
    print("  前一交易日：%s" % (info["prev_trade_date"] or "无"))
    print("  后一交易日：%s" % (info["next_trade_date"] or "无"))
    print("  数据源：%s（同步于 %s）" % (info["source"], info["synced_at"]))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="trade_calendar.py",
        description="A 股交易日历表：建表 / 同步 / 查询（方案 3.1 步骤 1）")
    parser.add_argument("--db", default=None, help="SQLite 数据库路径，默认 data/quant_data.db")
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("init", help="只建表，不同步")

    p_sync = sub.add_parser("sync", help="从数据源同步交易日历")
    p_sync.add_argument("--start", default=None, help="起始自然日 YYYY-MM-DD")
    p_sync.add_argument("--end", default=None, help="结束自然日 YYYY-MM-DD")
    p_sync.add_argument("--year-span", type=int, default=None,
                        help="用「今年 ±N 年」自动算区间（如 1 表示去年 1 月 1 日到明年 12 月 31 日），"
                             "设置后无需再给 --start/--end，适合放进每日计划任务")
    p_sync.add_argument("--source", default="auto",
                        help="auto / akshare / csv / json / builtin")
    p_sync.add_argument("--exchange", default=DEFAULT_EXCHANGE)

    p_info = sub.add_parser("info", help="查询某一天的日历信息")
    p_info.add_argument("date")

    p_nth = sub.add_parser("nth", help="某天之后第 N 个交易日")
    p_nth.add_argument("date")
    p_nth.add_argument("n", type=int)

    p_prev = sub.add_parser("prev", help="某天之前第 N 个交易日")
    p_prev.add_argument("date")
    p_prev.add_argument("n", type=int, nargs="?", default=1)

    p_month = sub.add_parser("month", help="检查某个月的自然日覆盖是否完整")
    p_month.add_argument("month", help="格式 YYYY-MM")

    sub.add_parser("doctor", help="日历表自洽性检查")

    p_exp = sub.add_parser("export-csv", help="导出整张日历表")
    p_exp.add_argument("path")

    p_hol = sub.add_parser("export-holidays", help="导出内置节假日表（离线兜底数据源）")
    p_hol.add_argument("path", nargs="?", default=HOLIDAY_CSV_REL)

    p_fill = sub.add_parser("fill", help="只补缺失日期（不覆盖已有行）")
    p_fill.add_argument("--start", default=None)
    p_fill.add_argument("--end", default=None)
    p_fill.add_argument("--year-span", type=int, default=None,
                        help="与 sync 同义：用「今年 ±N 年」自动算区间")
    p_fill.add_argument("--source", default="builtin", help="补洞用哪个数据源，默认 builtin")
    p_fill.add_argument("--exchange", default=DEFAULT_EXCHANGE)

    p_probe = sub.add_parser("probe", help="用 akshare 个股日线反查某天是否有成交")
    p_probe.add_argument("--code", default="000001")
    p_probe.add_argument("--date", required=True)

    args = parser.parse_args(argv)
    if not args.cmd:
        parser.print_help()
        return 2

    if args.cmd == "export-holidays":
        count = export_holiday_csv(args.path)
        print("已导出 %d 行到 %s" % (count, args.path))
        return 0

    if args.cmd == "probe":
        result = probe_trade_date_via_hist(args.code, args.date)
        if not result.get("ok"):
            print("反查不可用：%s" % result.get("reason"))
            return 3
        print("%s（%s）是否有一根日线：%s" % (result["date"], result["symbol"],
                                             "有，是交易日" if result["has_bar"] else "没有，非交易日或停牌"))
        return 0

    conn = connect(args.db)
    origin = init_schema(conn)

    try:
        if args.cmd == "init":
            print("建表完成。DDL 来源：%s" % origin)
            return 0

        if args.cmd == "sync":
            start, end = args.start, args.end
            if args.year_span is not None:
                this_year = dt.date.today().year
                span = abs(int(args.year_span))
                start = "%d-01-01" % (this_year - span)
                end = "%d-12-31" % (this_year + span)
            if not start or not end:
                print("错误：请同时给出 --start 与 --end，或改用 --year-span N。")
                return 2
            report = sync_calendar(conn, start, end,
                                   prefer=args.source, exchange=args.exchange)
            print("同步完成：%s" % report.brief())
            return 0

        if args.cmd == "fill":
            start, end = args.start, args.end
            if args.year_span is not None:
                this_year = dt.date.today().year
                span = abs(int(args.year_span))
                start = "%d-01-01" % (this_year - span)
                end = "%d-12-31" % (this_year + span)
            if not start or not end:
                print("错误：请同时给出 --start 与 --end，或改用 --year-span N。")
                return 2
            report = fill_missing(conn, start, end,
                                  prefer=args.source, exchange=args.exchange)
            print("补洞完成：%s" % report.brief())
            return 0

        if args.cmd == "info":
            _print_info(trade_date_info(conn, args.date))
            return 0

        if args.cmd == "nth":
            base = fmt_date(args.date)
            target = next_trade_date(conn, base, args.n)
            print("%s 之后第 %d 个交易日：%s" % (base, args.n, target or "超出日历覆盖范围，请先同步更晚的日期"))
            return 0

        if args.cmd == "prev":
            base = fmt_date(args.date)
            target = prev_trade_date(conn, base, args.n)
            print("%s 之前第 %d 个交易日：%s" % (base, args.n, target or "超出日历覆盖范围，请先同步更早的日期"))
            return 0

        if args.cmd == "month":
            year, month = args.month.split("-")
            stat = month_completeness(conn, int(year), int(month))
            print("%s：应有 %d 个自然日，表内 %d 个，缺失 %d 个，交易日 %d 天"
                  % (stat["month"], stat["expected_days"], stat["present_days"],
                     len(stat["missing_days"]), stat["open_count"]))
            if stat["missing_days"]:
                print("  缺失日期：%s" % "、".join(stat["missing_days"][:20]))
            print("  交易日列表：%s" % "、".join(stat["open_days"]))
            return 0

        if args.cmd == "doctor":
            issues = verify_integrity(conn)
            total = conn.execute("SELECT COUNT(*) AS c FROM trade_calendar").fetchone()["c"]
            print("表内共 %d 行；指纹 %s" % (total, calendar_fingerprint(conn)))
            if issues:
                print("发现 %d 个问题：" % len(issues))
                for item in issues[:30]:
                    print("  - %s" % item)
                return 1
            print("自洽性检查通过：前后交易日链接对称、无断链。")
            return 0

        if args.cmd == "export-csv":
            count = export_calendar_csv(conn, args.path)
            print("已导出 %d 行到 %s" % (count, args.path))
            return 0
    except DataLayerError as exc:
        print("错误：%s" % exc)
        return 1

    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
