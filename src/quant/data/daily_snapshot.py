# -*- coding: utf-8 -*-
"""
量化系统 · 数据层地基（二）：每日数据快照（版本化）
====================================================================
对应《个人量化交易系统落地方案》第 3.1 节「步骤 6：每日数据快照」。

做的事：
  1. 收盘后（或数据层当天更新跑完后）给当天用的数据打一个版本号：
         snapshot_id = 交易日 + 拉取时间，形如 20261008-153012
  2. 把「这一版里有什么」写成清单表 snapshot_manifest：
         每个数据集一行，存内容指纹 + 载荷 + 行数 + 原始文件路径
  3. 下游产物（名单 / 信号）生成时登记自己用了哪一版：
         artifact_snapshot_link：artifact_id <-> snapshot_id
  4. 以后任何时候都能问：
         「2026-10-08 的名单是用哪版数据算出来的」-> 答版本号
         「把那一版数据复现出来」-> 逐项还原并校验 sha256

设计要点：
  · 版本只增不改：同一天重跑会生成新版本，旧版本仍可复现（UNIQUE 约束兜底）。
  · 幂等：同一拉取时刻连跑两次，命中 UNIQUE(trade_date, captured_at)，
    清单表用 UPSERT，全表行数不变。
  · 「内容不变就不新建版本」：--dedupe 时按清单指纹复用当天已有的同内容版本。
  · 日期一律走交易日历表（trade_calendar），非交易日默认拒绝生成快照（--force 可强制），
    绝不用「系统日期减一」猜交易日。

依赖：仅 Python 标准库 + 同目录的 trade_calendar.py（共用一套建表 SQL）。

命令行示例：
    python daily_snapshot.py capture --date 2026-10-08 --source-dir _cache --patterns "*.json"
    python daily_snapshot.py daily --source-dir _cache --dedupe
    python daily_snapshot.py snapshots --date 2026-10-08
    python daily_snapshot.py show --snapshot-id 20261008-153012
    python daily_snapshot.py link --artifact list:20261008 --snapshot-id 20261008-153012
    python daily_snapshot.py why --artifact list:20261008
    python daily_snapshot.py reproduce --snapshot-id 20261008-153012 --out _replay
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import glob as globlib
import hashlib
import json
import os
import re
import sqlite3
import sys
from dataclasses import dataclass, field

try:
    from . import trade_calendar as tcal
except ImportError:  # 允许单独拷走本文件时优雅降级
    try:
        import trade_calendar as tcal
    except ImportError:
        tcal = None

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
DEFAULT_SOURCE = "local-cache"
MAX_INLINE_BYTES = 256 * 1024          # 超过此体积的载荷落盘，不塞进数据库
CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))   # 中国无夏令时，固定 +08:00
SAFE_KEY_RE = re.compile(r"[^0-9A-Za-z._\-]+")
STORAGE_MODES = ("inline", "file", "source-ref")
ENCODING_INLINE_TEXT = "inline-text"
ENCODING_INLINE_B64 = "inline-base64"
ENCODING_FILE_PREFIX = "file:"
ENCODING_SOURCE_REF = "source-ref"


class SnapshotError(Exception):
    """快照模块通用异常。"""


class NotATradeDateError(SnapshotError):
    """目标日期不是交易日，默认拒绝生成快照。"""


# 交易日历模块可能抛出的异常；单独拷走本文件时退化成 SnapshotError，保证 except 不出错
DataLayerError = tcal.DataLayerError if tcal is not None else SnapshotError


# ---------------------------------------------------------------------------
# 时间与版本号
# ---------------------------------------------------------------------------
def captured_now() -> dt.datetime:
    """当前拉取时刻（东八区，秒级）。"""
    return dt.datetime.now(CAPTURED_TZ).replace(microsecond=0)


def parse_captured(value) -> dt.datetime:
    """解析拉取时刻；不带时区时按东八区理解。"""
    if isinstance(value, dt.datetime):
        moment = value
    else:
        text = str(value).strip()
        try:
            moment = dt.datetime.fromisoformat(text)
        except ValueError:
            moment = dt.datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=CAPTURED_TZ)
    return moment.astimezone(CAPTURED_TZ).replace(microsecond=0)


def build_snapshot_id(trade_date: str, captured_at: dt.datetime) -> str:
    """版本号 = 交易日 + 拉取时间，形如 20261008-153012。"""
    compact = str(trade_date).replace("-", "")
    return "%s-%s" % (compact, captured_at.strftime("%H%M%S"))


def split_snapshot_id(snapshot_id: str) -> tuple[str, str]:
    """把版本号拆回 (交易日, 拉取时间 HH:MM:SS)。"""
    match = re.fullmatch(r"(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})", str(snapshot_id).strip())
    if not match:
        raise SnapshotError("版本号格式不对：%s，应形如 20261008-153012" % snapshot_id)
    y, m, d, hh, mm, ss = match.groups()
    return ("%s-%s-%s" % (y, m, d), "%s:%s:%s" % (hh, mm, ss))


def data_version_tag(snapshot_id: str) -> str:
    """给下游文件用的数据版本标记，写进名单/信号里便于回溯。"""
    return "dv-%s" % snapshot_id


# ---------------------------------------------------------------------------
# 载荷与指纹
# ---------------------------------------------------------------------------
def sha256_hex(raw: bytes) -> str:
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def safe_key(item_key: str) -> str:
    """把条目名转成安全的文件名。"""
    return SAFE_KEY_RE.sub("_", item_key).strip("_") or "item"


def _read_text(path: str) -> str:
    """按 UTF-8 / UTF-8-BOM / GBK 依次尝试读取文本（行情缓存多为 UTF-8）。"""
    with open(path, "rb") as fh:
        raw = fh.read()
    for encoding in ("utf-8-sig", "utf-8", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def infer_row_count(text: str, fallback: int = 1) -> int:
    """尽力推断载荷有多少「行记录」：JSON 数组取长度，JSON 对象取常见数据字段，
    否则按非空行数。推断不出来时返回 fallback，绝不瞎猜成 0。"""
    stripped = text.strip()
    if not stripped:
        return 0
    if stripped[0] in "[{":
        try:
            data = json.loads(stripped)
        except Exception:  # noqa: BLE001
            data = None
        if isinstance(data, list):
            return len(data)
        if isinstance(data, dict):
            for key in ("data", "rows", "list", "items", "records", "klines"):
                value = data.get(key)
                if isinstance(value, list):
                    return len(value)
            return len(data) if data else 0
    lines = [line for line in stripped.splitlines() if line.strip()]
    return len(lines) if lines else fallback


@dataclass
class SnapshotItem:
    """快照里的一个数据集。"""
    item_key: str                       # 唯一名，例如 universe:all_a / kline:600519.SH
    content: str = ""                   # 文本载荷（storage=source-ref 时可留空）
    item_type: str = ""                 # 类型，缺省从 item_key 的 "前缀:" 推断
    source_ref: str = ""                # 原始文件路径，用于追溯
    raw_bytes: bytes | None = None      # 非文本载荷（会以 base64 存储）
    row_count: int | None = None        # 显式行数，缺省自动推断

    def resolved_type(self) -> str:
        if self.item_type:
            return self.item_type
        if ":" in self.item_key:
            return self.item_key.split(":", 1)[0]
        return "raw"


def load_items_from_dir(source_dir: str, patterns=("*.json",), key_prefix: str = "",
                        item_type: str = "") -> list[SnapshotItem]:
    """把目录下的缓存文件收集成快照条目。

    把目录下当天落地的原始数据收集成快照条目：按通配符扫目录、逐个算指纹，
    不解析内容也不改写任何文件，只负责「收进来 + 记账」。
    """
    if not os.path.isdir(source_dir):
        raise SnapshotError("数据目录不存在：%s" % source_dir)
    if isinstance(patterns, str):
        patterns = tuple(p.strip() for p in patterns.split(",") if p.strip())
    paths: list[str] = []
    for pattern in patterns:
        paths.extend(globlib.glob(os.path.join(source_dir, pattern), recursive=True))
    paths = sorted({os.path.abspath(p) for p in paths if os.path.isfile(p)})
    items: list[SnapshotItem] = []
    for path in paths:
        rel = os.path.relpath(path, source_dir).replace(os.sep, "/")
        key = rel
        if key_prefix:
            key = key_prefix if key_prefix.endswith(":") else key_prefix + ":"
            key = key + rel
        items.append(SnapshotItem(
            item_key=key,
            content=_read_text(path),
            item_type=item_type,
            source_ref=path,
        ))
    return items


def items_fingerprint(items: list[SnapshotItem], storage: str = "inline") -> str:
    """只按「条目名 + 内容指纹」算清单指纹，用于判断内容是否变化。"""
    pairs = []
    for item in items:
        raw = item.raw_bytes if item.raw_bytes is not None else item.content.encode("utf-8")
        pairs.append("%s\0%s" % (item.item_key, hashlib.sha256(raw).hexdigest()))
    digest = hashlib.sha256("\n".join(sorted(pairs)).encode("utf-8")).hexdigest()
    _ = storage
    return "sha256:" + digest[:32]


# ---------------------------------------------------------------------------
# 快照写入
# ---------------------------------------------------------------------------
@dataclass
class SnapshotResult:
    snapshot_id: str
    trade_date: str
    captured_at: str
    source: str
    item_count: int
    row_count: int
    checksum: str
    reused: bool = False                # True = 复用了当天同内容的已有版本
    warnings: list[str] = field(default_factory=list)

    def brief(self) -> str:
        return ("数据版本 %s（交易日 %s，拉取于 %s，数据源 %s）：%d 个数据集 / %d 行%s"
                % (self.snapshot_id, self.trade_date, self.captured_at, self.source,
                   self.item_count, self.row_count, "，复用已有版本" if self.reused else ""))


def _require_calendar():
    if tcal is None:
        raise SnapshotError(
            "找不到 trade_calendar.py（交易日历模块）。请把它与本文件放在同一个目录，"
            "快照必须凭交易日历判断交易日，不允许用自然日推算。")
    return tcal


def latest_snapshot(conn: sqlite3.Connection, trade_date: str) -> sqlite3.Row | None:
    """取某个交易日最新的一版快照。"""
    return conn.execute(
        "SELECT * FROM data_snapshot WHERE trade_date = ? ORDER BY captured_at DESC, snapshot_id DESC LIMIT 1",
        (str(trade_date),)).fetchone()


def snapshots_for_date(conn: sqlite3.Connection, trade_date: str) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM data_snapshot WHERE trade_date = ? ORDER BY captured_at, snapshot_id",
        (str(trade_date),)).fetchall()


def snapshot_row(conn: sqlite3.Connection, snapshot_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM data_snapshot WHERE snapshot_id = ?", (snapshot_id,)).fetchone()


def snapshot_items(conn: sqlite3.Connection, snapshot_id: str) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM snapshot_manifest WHERE snapshot_id = ? ORDER BY item_key",
        (snapshot_id,)).fetchall()


def default_blob_root(db_path: str | None = None) -> str:
    base = os.path.dirname(os.path.abspath(tcal.default_db_path() if tcal else (db_path or ".")))
    return os.path.join(base, "snapshots")


def create_snapshot(conn: sqlite3.Connection, trade_date, items: list[SnapshotItem],
                    source: str = DEFAULT_SOURCE, captured_at=None, storage: str = "inline",
                    blob_root: str | None = None, dedupe: bool = False, note: str | None = None,
                    require_trade_date: bool = True, force: bool = False,
                    verbose: bool = True) -> SnapshotResult:
    """为一个交易日生成数据快照（幂等、可复现）。

    参数：
      trade_date        交易日（YYYY-MM-DD），必须能在交易日历表里查到
      items             快照条目列表（见 SnapshotItem / load_items_from_dir）
      captured_at       拉取时刻；显式传入同一个时刻即视为「同一版本重跑」
      storage           inline（默认）/ file / source-ref，见 接入说明.md
      dedupe            True 时：若当天已有清单指纹相同的版本，直接复用，不新建版本
      force             True 时：允许在非交易日生成快照（会写进 note）
    """
    calendar = _require_calendar()
    trade_date = calendar.fmt_date(trade_date)
    moment = parse_captured(captured_at) if captured_at else captured_now()
    snapshot_id = build_snapshot_id(trade_date, moment)
    warnings: list[str] = []

    if storage not in STORAGE_MODES:
        raise SnapshotError("storage 只能是 %s 之一" % "/".join(STORAGE_MODES))

    # ① 交易日校验：走日历表，非交易日默认拒绝。
    # ★ 2026-11-16 降级：日历续期没跟上时（trade_calendar 只到 2026-12-31、
    #   检查线已推到 2027-01-11），严格版 trade_date_info 会抛 CalendarMissingError，
    #   把「版本化、可回查、可复现」这条主线整条打成 FAIL —— 一个 P2 的等待态，
    #   把一个 P0 的核心承诺打断了。所以这里改用降级接口：
    #   缺行时**不抛异常、不推算自然日**，照常出版本，但版本备注写死降级原因，
    #   且版本号仍是当日（口径不改），只是内容如实标注「沿用表内最近交易日」。
    info = calendar.trade_date_info_safe(conn, trade_date)
    if info.get("degraded"):
        warnings.append(info["calendar_note"])
        note = (note + " | " + info["calendar_note"] if note else info["calendar_note"])
    elif not info["is_open"]:
        if not (force or not require_trade_date):
            raise NotATradeDateError(
                "%s 不是交易日（日历表数据源 %s），收盘快照不应在这一天生成。\n"
                "  若确实要留痕，可加 --force；它会在版本备注里标注 forced。"
                % (trade_date, info["source"]))
        warnings.append("%s 不是交易日，本次为强制生成。" % trade_date)
        note = (note + " | forced:非交易日" if note else "forced:非交易日")

    if not items:
        raise SnapshotError("没有任何快照条目：请检查 --source-dir 与 --patterns，或直接传入 items。")

    # ② 内容不变则复用当天已有版本（可选）
    fingerprint = items_fingerprint(items, storage)
    if dedupe:
        existing = conn.execute(
            "SELECT * FROM data_snapshot WHERE trade_date = ? AND checksum = ? "
            "ORDER BY captured_at DESC LIMIT 1", (trade_date, fingerprint)).fetchone()
        if existing:
            reused = SnapshotResult(existing["snapshot_id"], existing["trade_date"],
                                    existing["captured_at"], existing["source"],
                                    existing["item_count"], existing["row_count"],
                                    existing["checksum"], reused=True,
                                    warnings=["内容与当天已有版本一致，复用 %s" % existing["snapshot_id"]])
            if verbose:
                print("已生成快照：" + reused.brief())
                for item in reused.warnings:
                    print("  ! %s" % item)
            return reused

    # ③ 逐项落库：体积大的自动转为落盘（file 模式）
    blob_dir = None
    if blob_root is None:
        blob_root = default_blob_root()
    manifest_rows = []
    total_rows = 0
    for item in items:
        if item.raw_bytes is not None:
            raw = item.raw_bytes
            payload, encoding = base64.b64encode(raw).decode("ascii"), ENCODING_INLINE_B64
        else:
            raw = item.content.encode("utf-8")
            payload, encoding = item.content, ENCODING_INLINE_TEXT

        if storage == "source-ref":
            if not item.source_ref:
                raise SnapshotError("storage=source-ref 时每个条目都必须有 source_ref：%s" % item.item_key)
            payload, encoding = item.source_ref, ENCODING_SOURCE_REF
            warnings.append("条目 %s 只在原始文件仍存在时可复现（source-ref 模式）" % item.item_key)
        elif storage == "file" or len(raw) > MAX_INLINE_BYTES:
            if storage == "inline":
                warnings.append("条目 %s 体积 %d 字节，超过 inline 上限 %d，自动转为落盘(file)模式"
                                % (item.item_key, len(raw), MAX_INLINE_BYTES))
            blob_dir = os.path.join(blob_root, snapshot_id)
            os.makedirs(blob_dir, exist_ok=True)
            relative = safe_key(item.item_key)
            with open(os.path.join(blob_dir, relative), "wb") as fh:
                fh.write(raw)
            payload, encoding = relative, ENCODING_FILE_PREFIX + relative

        rows = item.row_count if item.row_count is not None else infer_row_count(
            item.content if item.raw_bytes is None else "")
        if item.row_count is None and item.raw_bytes is not None:
            rows = 1
        total_rows += rows
        manifest_rows.append((
            snapshot_id, item.item_key, item.resolved_type(), encoding, payload,
            sha256_hex(raw), len(raw), rows, item.source_ref or None, tcal.now_iso() if tcal else ""))
        _ = encoding

    # ④ 主表 + 清单表在同一事务里写；UNIQUE 约束兜底重复写入
    with conn:
        conn.execute(
            """
            INSERT INTO data_snapshot
                (snapshot_id, trade_date, captured_at, source, item_count, row_count,
                 checksum, blob_root, note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (snapshot_id) DO UPDATE SET
                source       = excluded.source,
                note         = excluded.note
            """,
            (snapshot_id, trade_date, moment.isoformat(), source, len(manifest_rows),
             total_rows, fingerprint, blob_dir, note,
             tcal.now_iso() if tcal else moment.isoformat()))
        conn.executemany(
            """
            INSERT INTO snapshot_manifest
                (snapshot_id, item_key, item_type, payload_encoding, payload,
                 payload_hash, byte_size, row_count, source_ref, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (snapshot_id, item_key) DO UPDATE SET
                item_type        = excluded.item_type,
                payload_encoding = excluded.payload_encoding,
                payload          = excluded.payload,
                payload_hash     = excluded.payload_hash,
                byte_size        = excluded.byte_size,
                row_count        = excluded.row_count,
                source_ref       = excluded.source_ref
            """,
            manifest_rows)
        # 以数据库里的实际内容回算聚合值，保证「连跑两次口径一致」
        agg = conn.execute(
            "SELECT COUNT(*) AS c, IFNULL(SUM(row_count), 0) AS r FROM snapshot_manifest WHERE snapshot_id = ?",
            (snapshot_id,)).fetchone()
        conn.execute(
            "UPDATE data_snapshot SET item_count = ?, row_count = ?, checksum = ? WHERE snapshot_id = ?",
            (agg["c"], agg["r"], fingerprint, snapshot_id))

    result = SnapshotResult(snapshot_id, trade_date, moment.isoformat(), source,
                            agg["c"], agg["r"], fingerprint, reused=False, warnings=warnings)
    if verbose:
        print("已生成快照：" + result.brief())
        for item in warnings:
            print("  ! %s" % item)
    return result


# ---------------------------------------------------------------------------
# 下游产物绑定与回查
# ---------------------------------------------------------------------------
def link_artifact(conn: sqlite3.Connection, artifact_id: str, snapshot_id: str,
                  note: str | None = None) -> bool:
    """登记「某个下游产物（名单/信号）是用哪一版数据算出来的」。"""
    row = snapshot_row(conn, snapshot_id)
    if row is None:
        raise SnapshotError("版本不存在：%s，请先用 capture 生成。" % snapshot_id)
    with conn:
        conn.execute(
            """
            INSERT INTO artifact_snapshot_link (artifact_id, snapshot_id, linked_at, note)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (artifact_id, snapshot_id) DO UPDATE SET note = excluded.note
            """,
            (artifact_id, snapshot_id, tcal.now_iso() if tcal else captured_now().isoformat(), note))
    return True


def artifact_snapshots(conn: sqlite3.Connection, artifact_id: str) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT s.*, l.linked_at, l.note AS link_note FROM artifact_snapshot_link l "
        "JOIN data_snapshot s ON s.snapshot_id = l.snapshot_id "
        "WHERE l.artifact_id = ? ORDER BY s.captured_at DESC, s.snapshot_id DESC",
        (artifact_id,)).fetchall()


def artifact_snapshot(conn: sqlite3.Connection, artifact_id: str) -> sqlite3.Row | None:
    """回查「这个名单用的是哪一版数据」，取最近一次绑定。"""
    rows = artifact_snapshots(conn, artifact_id)
    return rows[0] if rows else None


def explain_artifact(conn: sqlite3.Connection, artifact_id: str) -> dict:
    """回答「那天的名单是用哪版数据算出来的」，并说明这一版能否复现。"""
    rows = artifact_snapshots(conn, artifact_id)
    if not rows:
        return {"found": False, "artifact_id": artifact_id,
                "message": "没有查到 %s 的数据版本绑定记录。" % artifact_id}
    row = rows[0]
    items = snapshot_items(conn, row["snapshot_id"])
    reproducible, not_reproducible = [], []
    for item in items:
        encoding = item["payload_encoding"]
        if encoding.startswith(ENCODING_FILE_PREFIX):
            path = os.path.join(row["blob_root"] or default_blob_root(), row["snapshot_id"],
                                encoding[len(ENCODING_FILE_PREFIX):])
            (reproducible if os.path.isfile(path) else not_reproducible).append(item["item_key"])
        elif encoding == ENCODING_SOURCE_REF:
            path = item["payload"]
            (reproducible if os.path.isfile(path) else not_reproducible).append(item["item_key"])
        else:
            reproducible.append(item["item_key"])
    message = ("产物 %s 用的是数据版本 %s（交易日 %s，拉取于 %s，数据源 %s）："
               "%d 个数据集 / %d 行，清单指纹 %s。"
               % (artifact_id, row["snapshot_id"], row["trade_date"], row["captured_at"],
                  row["source"], row["item_count"], row["row_count"], row["checksum"]))
    if not_reproducible:
        message += " 其中 %d 个条目当前不可复现（原始文件已不在）：%s。" % (
            len(not_reproducible), "、".join(not_reproducible[:5]))
    else:
        message += " 该版本的 %d 个条目均可复现。" % len(reproducible)
    return {"found": True, "artifact_id": artifact_id, "snapshot": dict(row), "items": items,
            "reproducible": reproducible, "not_reproducible": not_reproducible,
            "message": message, "link_history": [dict(r) for r in rows]}


def provenance_for_date(conn: sqlite3.Connection, trade_date: str) -> dict:
    """某个交易日：有几版数据、各版本被哪些产物用了。"""
    versions = snapshots_for_date(conn, trade_date)
    detail = []
    for row in versions:
        links = conn.execute(
            "SELECT artifact_id, note FROM artifact_snapshot_link WHERE snapshot_id = ? ORDER BY artifact_id",
            (row["snapshot_id"],)).fetchall()
        detail.append({"snapshot_id": row["snapshot_id"], "captured_at": row["captured_at"],
                       "source": row["source"], "item_count": row["item_count"],
                       "row_count": row["row_count"], "checksum": row["checksum"],
                       "artifacts": [r["artifact_id"] for r in links]})
    return {"trade_date": trade_date, "version_count": len(versions), "versions": detail}


# ---------------------------------------------------------------------------
# 复现
# ---------------------------------------------------------------------------
@dataclass
class ReproReport:
    snapshot_id: str
    out_dir: str
    items: list[dict]
    all_match: bool

    def brief(self) -> str:
        ok = sum(1 for i in self.items if i["ok"])
        return ("复现 %s -> %s：%d/%d 个条目校验通过%s"
                % (self.snapshot_id, self.out_dir, ok, len(self.items),
                   "" if self.all_match else "（存在不一致或文件缺失）"))


def reproduce_snapshot(conn: sqlite3.Connection, snapshot_id: str, out_dir: str,
                       verify: bool = True) -> ReproReport:
    """把某一版数据原样还原到 out_dir，并逐项比对 sha256。

    这就是「那一版数据还能复现」的机器化判据：不是嘴上说能，是逐项指纹比对。
    """
    row = snapshot_row(conn, snapshot_id)
    if row is None:
        raise SnapshotError("版本不存在：%s" % snapshot_id)
    os.makedirs(out_dir, exist_ok=True)
    report_items = []
    for item in snapshot_items(conn, snapshot_id):
        encoding = item["payload_encoding"]
        target = os.path.join(out_dir, safe_key(item["item_key"]))
        note = ""
        try:
            if encoding == ENCODING_INLINE_TEXT:
                raw = item["payload"].encode("utf-8")
            elif encoding == ENCODING_INLINE_B64:
                raw = base64.b64decode(item["payload"].encode("ascii"))
            elif encoding.startswith(ENCODING_FILE_PREFIX):
                source = os.path.join(row["blob_root"] or default_blob_root(), snapshot_id,
                                      encoding[len(ENCODING_FILE_PREFIX):])
                with open(source, "rb") as fh:
                    raw = fh.read()
            elif encoding == ENCODING_SOURCE_REF:
                with open(item["payload"], "rb") as fh:
                    raw = fh.read()
                note = "从原始文件读取：%s" % item["payload"]
            else:
                raise SnapshotError("未知的载荷编码：%s" % encoding)
        except FileNotFoundError as exc:
            report_items.append({"item_key": item["item_key"], "ok": False, "expected": item["payload_hash"],
                                 "actual": None, "bytes": 0,
                                 "note": "文件缺失，无法复现：%s" % exc})
            continue
        with open(target, "wb") as fh:
            fh.write(raw)
        actual = sha256_hex(raw)
        ok = (actual == item["payload_hash"]) if verify else True
        report_items.append({"item_key": item["item_key"], "ok": ok,
                             "expected": item["payload_hash"], "actual": actual,
                             "bytes": len(raw), "path": target, "note": note})
    report = ReproReport(snapshot_id, out_dir, report_items,
                         all(i["ok"] for i in report_items) if report_items else False)
    return report


# ---------------------------------------------------------------------------
# 自动入口：数据层跑完当天更新后生成快照
# ---------------------------------------------------------------------------
def capture_from_db(conn: sqlite3.Connection, trade_date: str | None = None, *,
                    dedupe: bool = True, verbose: bool = True,
                    source: str = "db:engine-input") -> "SnapshotResult | None":
    """把**引擎当天实际吃到的输入**打成快照，直接读库，不依赖缓存目录。

    【为什么要这个入口 · 2026-10-26 巡检 #15「PIT 快照三张表全空」】
    `data_snapshot` / `snapshot_manifest` / `artifact_snapshot_link` 三张表 **0 行**。
    功能本身是齐的（create_snapshot / reproduce / why 都在），缺的是**没人调它**：
    原来的唯一入口 `load_items_from_dir()` 要求传一个存着 json 缓存的目录，
    而引擎现在直接从库、从行情接口取数，那个目录根本不存在 ⇒ 快照永远打不出来。
    「可复现」这件事就这么一直挂着绿灯却从未发生过。

    所以补一条**从库里取输入**的入口：快照的内容不是"某个目录里有什么文件"，
    而是"那天引擎到底读了哪些数据、会不会再读一次还是一样"。

    条目（4 个）：
        `universe:authority`  当天权威池代码表
        `quote:signal_quote`  当天全部行情行（引擎打分前的原始输入）
        `params:engine`       引擎参数（取前几只 / 持有几天 / 成本 / 池来源）
        `run:signal`          当天 signal_run 那一行（批次号、版本、池大小）

    非交易日 / 当天没有信号批次 → 返回 None 并说明，不硬造一份空快照。
    """
    calendar = _require_calendar()

    if trade_date:
        day = calendar.fmt_date(trade_date)
    else:
        row = conn.execute(
            "SELECT MAX(trade_date) FROM signal_quote").fetchone()
        day = calendar.fmt_date(row[0]) if row and row[0] else None
    if not day:
        if verbose:
            print("跳过：库里没有任何行情，无从判断「今天」是哪天。")
        return None

    info = calendar.trade_date_info_safe(conn, day)
    if info.get("degraded"):
        if verbose:
            print("日历缺行（%s）→ 降级出版本，备注已标注。" % info["calendar_note"])
    elif not info["is_open"]:
        if verbose:
            print("跳过：%s 不是交易日（日历来源 %s）。" % (day, info["source"]))
        return None

    quotes = conn.execute(
        "SELECT code, name, trade_date, open, high, low, close, volume, amount "
        "FROM signal_quote WHERE trade_date = ? ORDER BY code", (day,)).fetchall()
    if not quotes:
        if verbose:
            print("跳过：%s 没有行情行（signal_quote 为空）—— 当天引擎没取到数，"
                  "不该有一份「看起来正常」的快照。" % day)
        return None

    run = conn.execute(
        "SELECT * FROM signal_run WHERE trade_date = ? ORDER BY run_id DESC LIMIT 1",
        (day,)).fetchone()

    items: list[SnapshotItem] = []

    codes = [str(r[0]) for r in quotes]
    items.append(SnapshotItem(
        item_key="universe:authority",
        content=json.dumps({"tradeDate": day, "count": len(codes), "codes": codes},
                           ensure_ascii=False),
        item_type="universe",
        row_count=len(codes),
        source_ref="pool_registry / signal_quote@%s" % day))

    payload = [{"code": r[0], "name": r[1], "tradeDate": r[2], "open": r[3],
                "high": r[4], "low": r[5], "close": r[6], "volume": r[7],
                "amount": r[8]} for r in quotes]
    items.append(SnapshotItem(
        item_key="quote:signal_quote",
        content=json.dumps(payload, ensure_ascii=False),
        item_type="quote",
        row_count=len(payload),
        source_ref="quant_data.db:signal_quote"))

    params = {}
    try:
        params = {str(r[0]): r[1] for r in conn.execute(
            "SELECT param, value_json FROM param_baseline")}
    except Exception:                    # noqa: BLE001
        params = {}
    items.append(SnapshotItem(
        item_key="params:engine",
        content=json.dumps({"tradeDate": day, "params": params}, ensure_ascii=False),
        item_type="params",
        row_count=len(params),
        source_ref="quant_data.db:param_baseline"))

    if run is not None:
        run_d = {k: run[k] for k in run.keys()}
        items.append(SnapshotItem(
            item_key="run:signal",
            content=json.dumps(run_d, ensure_ascii=False, default=str),
            item_type="run",
            row_count=1,
            source_ref="quant_data.db:signal_run"))

    return create_snapshot(conn, day, items, source=source, dedupe=dedupe,
                           storage="inline", verbose=verbose,
                           note="引擎当天输入（from-db），%d 只行情 / %d 个参数"
                                % (len(payload), len(params)))


def run_daily_update(conn: sqlite3.Connection, source_dir: str, patterns=("*.json",),
                     key_prefix: str = "", item_type: str = "", storage: str = "inline",
                     blob_root: str | None = None, dedupe: bool = True,
                     captured_at=None, source: str = DEFAULT_SOURCE,
                     verbose: bool = True) -> SnapshotResult | None:
    """每日流水线入口：判断今天是不是交易日，是就自动打快照。

    Windows 计划任务里直接调这个入口即可，不需要人工点击：
        python daily_snapshot.py daily --source-dir <项目根目录>/data/cache
    非交易日会明确跳过（不是悄悄成功），并说明依据的日历数据源。
    """
    calendar = _require_calendar()
    moment = parse_captured(captured_at) if captured_at else captured_now()
    today = moment.strftime(calendar.DATE_FMT)
    # ★ 2026-11-16 降级：严格版 trade_date_info 在日历缺行时抛异常，
    #   会把整个日更链的快照步骤打成 FAIL。改用降级接口：缺行时照常出版本，
    #   降级原因写进版本备注（create_snapshot 里统一处理）。
    info = calendar.trade_date_info_safe(conn, today)
    if info.get("degraded"):
        if verbose:
            print("日历缺行（%s）→ 降级出版本，备注已标注。" % info["calendar_note"])
    elif not info["is_open"]:
        if verbose:
            print("跳过：%s 不是交易日（日历来源 %s），今天不会有收盘数据需要快照。"
                  % (today, info["source"]))
        return None
    items = load_items_from_dir(source_dir, patterns, key_prefix=key_prefix, item_type=item_type)
    if not items:
        if verbose:
            print("跳过：%s 里没有匹配 %s 的文件，无可快照的数据。" % (source_dir, patterns))
        return None
    return create_snapshot(conn, today, items, source=source, captured_at=moment,
                           storage=storage, blob_root=blob_root, dedupe=dedupe, verbose=verbose)


# ---------------------------------------------------------------------------
# 命令行
# ---------------------------------------------------------------------------
def _connect(db_path: str | None) -> sqlite3.Connection:
    if tcal is None:
        raise SnapshotError("找不到 trade_calendar.py，无法建表/连库。")
    conn = tcal.connect(db_path)
    tcal.init_schema(conn)
    return conn


def _print_snapshot(row: sqlite3.Row, conn: sqlite3.Connection, show_items: bool = False) -> None:
    print("数据版本 %s" % row["snapshot_id"])
    print("  交易日：%s    拉取于：%s" % (row["trade_date"], row["captured_at"]))
    print("  数据源：%s" % row["source"])
    print("  清单：%d 个数据集 / %d 行，指纹 %s" % (row["item_count"], row["row_count"], row["checksum"]))
    if row["note"]:
        print("  备注：%s" % row["note"])
    links = conn.execute("SELECT artifact_id FROM artifact_snapshot_link WHERE snapshot_id = ? "
                         "ORDER BY artifact_id", (row["snapshot_id"],)).fetchall()
    if links:
        print("  使用它的下游产物：%s" % "、".join(r["artifact_id"] for r in links))
    if show_items:
        for item in snapshot_items(conn, row["snapshot_id"]):
            print("    - %-28s %-8s %6d 行 %8d 字节 %s"
                  % (item["item_key"], item["item_type"], item["row_count"],
                     item["byte_size"], item["payload_hash"][:22] + "…"))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="daily_snapshot.py",
        description="每日数据快照：版本化、可回查、可复现（方案 3.1 步骤 6）")
    parser.add_argument("--db", default=None, help="SQLite 数据库路径，默认 data/quant_data.db")
    sub = parser.add_subparsers(dest="cmd")

    def add_capture_args(p):
        p.add_argument("--source-dir", required=True, help="当天数据所在目录（如 <项目根>/data/cache）")
        p.add_argument("--patterns", default="*.json", help="通配符，逗号分隔，如 \"*.json,_*.json\"")
        p.add_argument("--key-prefix", default="", help="条目名前缀，如 universe: / kline:")
        p.add_argument("--item-type", default="", help="条目类型，缺省从条目名推断")
        p.add_argument("--storage", default="inline", choices=list(STORAGE_MODES))
        p.add_argument("--blob-root", default=None, help="载荷落盘根目录，默认 <db目录>/snapshots")
        p.add_argument("--source-name", default=DEFAULT_SOURCE, help="数据源标识，写进版本记录")
        p.add_argument("--at", default=None, help="显式指定拉取时刻（ISO8601），用于重跑同一版本")
        p.add_argument("--note", default=None)

    p_cap = sub.add_parser("capture", help="为指定交易日生成快照")
    p_cap.add_argument("--date", required=True)
    add_capture_args(p_cap)
    p_cap.add_argument("--dedupe", action="store_true", help="内容不变则复用当天已有版本")
    p_cap.add_argument("--force", action="store_true", help="非交易日也强制生成")

    p_fromdb = sub.add_parser(
        "from-db",
        help="从库里给当天引擎输入打快照（#15：不依赖缓存目录，日更末尾自动调）")
    p_fromdb.add_argument("--date", default=None, help="交易日，缺省取库里最新行情日")
    p_fromdb.add_argument("--no-dedupe", action="store_true", help="内容相同也新开一版")

    p_daily = sub.add_parser("daily", help="自动入口：按交易日历判断今天是否交易日后生成快照")
    add_capture_args(p_daily)
    p_daily.add_argument("--no-dedupe", action="store_true")

    p_list = sub.add_parser("snapshots", help="列出某交易日的所有数据版本")
    p_list.add_argument("--date", required=True)

    p_show = sub.add_parser("show", help="查看某个版本的清单")
    p_show.add_argument("--snapshot-id", required=True)

    p_link = sub.add_parser("link", help="登记下游产物与数据版本的绑定")
    p_link.add_argument("--artifact", required=True, help="如 list:20261008")
    p_link.add_argument("--snapshot-id", required=True)
    p_link.add_argument("--note", default=None)

    p_why = sub.add_parser("why", help="回查：这个产物用的是哪一版数据，能否复现")
    p_why.add_argument("--artifact", required=True)

    p_day = sub.add_parser("day", help="某交易日的版本情况与产物使用情况")
    p_day.add_argument("--date", required=True)

    p_rep = sub.add_parser("reproduce", help="把某一版数据复现到目录并校验指纹")
    p_rep.add_argument("--snapshot-id", required=True)
    p_rep.add_argument("--out", required=True)

    args = parser.parse_args(argv)
    if not args.cmd:
        parser.print_help()
        return 2

    try:
        conn = _connect(args.db)

        if args.cmd == "from-db":
            res = capture_from_db(conn, args.date, dedupe=not args.no_dedupe)
            if res is None:
                return 3
            print(("复用" if getattr(res, "reused", False) else "新版本")
                  + " %s · %s · %d 个数据集 / %d 行"
                  % (res.snapshot_id, res.trade_date, res.item_count, res.row_count))
            for w in res.warnings:
                print("  注：" + w)
            return 0

        if args.cmd == "capture":
            items = load_items_from_dir(args.source_dir, args.patterns,
                                        key_prefix=args.key_prefix, item_type=args.item_type)
            result = create_snapshot(conn, args.date, items, source=args.source_name,
                                     captured_at=args.at, storage=args.storage,
                                     blob_root=args.blob_root, dedupe=args.dedupe,
                                     note=args.note, force=args.force)
            return 0

        if args.cmd == "daily":
            run_daily_update(conn, args.source_dir, patterns=args.patterns,
                             key_prefix=args.key_prefix, item_type=args.item_type,
                             storage=args.storage, blob_root=args.blob_root,
                             dedupe=not args.no_dedupe, captured_at=args.at,
                             source=args.source_name)
            # 返回 None 只可能是**明确跳过**（非交易日 / 无匹配文件），不是失败：
            # create_snapshot 的每条失败路径都 raise（SnapshotError /
            # NotATradeDateError），由 main 末尾的 except 接住 → 打印 + 返回 1；
            # 其它意外异常照冒。两条路都不是 0，所以这里恒 0 不会吞失败。
            # 旧写法 `return 0 if result else 0` 是恒真式，看着像「失败也吞成 0」，
            # 会诱人改成 `else 1` —— 那会把节假日正常跳过判成失败。别改。
            return 0

        if args.cmd == "snapshots":
            rows = snapshots_for_date(conn, args.date)
            if not rows:
                print("%s 没有任何数据版本。" % args.date)
                return 0
            for row in rows:
                _print_snapshot(row, conn)
            return 0

        if args.cmd == "show":
            row = snapshot_row(conn, args.snapshot_id)
            if row is None:
                print("版本不存在：%s" % args.snapshot_id)
                return 1
            _print_snapshot(row, conn, show_items=True)
            return 0

        if args.cmd == "link":
            link_artifact(conn, args.artifact, args.snapshot_id, note=args.note)
            print("已登记：%s 使用数据版本 %s" % (args.artifact, args.snapshot_id))
            return 0

        if args.cmd == "why":
            answer = explain_artifact(conn, args.artifact)
            print(answer["message"])
            return 0 if answer["found"] else 1

        if args.cmd == "day":
            detail = provenance_for_date(conn, args.date)
            print("%s 共有 %d 个数据版本：" % (args.date, detail["version_count"]))
            for item in detail["versions"]:
                print("  %s  拉取 %s  %d 项/%d 行  被用于：%s"
                      % (item["snapshot_id"], item["captured_at"], item["item_count"],
                         item["row_count"], "、".join(item["artifacts"]) or "（暂无）"))
            return 0

        if args.cmd == "reproduce":
            report = reproduce_snapshot(conn, args.snapshot_id, args.out)
            print(report.brief())
            for item in report.items:
                print("  [%s] %s %s" % ("OK" if item["ok"] else "FAIL", item["item_key"],
                                        item.get("note", "")))
            return 0 if report.all_match else 1
    except (SnapshotError, DataLayerError) as exc:
        print("错误：%s" % exc)
        return 1

    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
