# -*- coding: utf-8 -*-
"""daily_backup.py —— 每日整库一致性备份（backup-0.1.0，2026-11-04 P0）

为什么要有它
------------
`data/backup/` 此前只有一份 2026-10-26 的手工副本；`retention.py` 只删不备。
主库一旦损坏（断电写坏 / 误操作 / 进程崩溃），没有任何「同一天的一致副本」可回退。
2026-11-04 的空壳 run 处置也要先有备份才能动库 —— 这是同一条纪律。

做法的三条纪律
--------------
  · **VACUUM INTO**：SQLite 官方的一致性快照，在线读取、不拷贝 WAL 的半截状态；
  · **先写 .tmp 再 os.replace**：中途崩溃只会留下 .tmp，不会留下一个「看起来像备份」的半截文件；
  · **写完必须自检**：备份能打开（integrity_check=ok）+ 表数量与主库一致，两条都过才算成功。

保留份数
--------
本模块只清理**自己产出的** `quant_data_YYYYMMDD.db`（严格正则匹配，绝不碰
`quant_data_before_tzfix_*.db` 这类历史手工副本），按文件名日期留最新 7 份。
`retention.py` 的 backup 规则也同步改成 7 —— 两个数字必须是同一个，否则会互相删。

用法
----
    python -m quant.data.daily_backup            # 备份 + 校验 + 保留 7 份
    python -m quant.data.daily_backup --json     # 机读输出
    python qs.py data --action backup            # 日更链里的统一入口（转发到本模块）

退出码：0 成功 / 1 失败（失败必须让 orchestrator 判红并告警）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional

VERSION = "backup-0.1.0"
ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DB = ROOT / "data" / "quant_data.db"
DEFAULT_DIR = ROOT / "data" / "backup"
KEEP = 7                    # 与 retention.py 的 backup 规则同数（不要各写一个）

# 只认本模块自己的产物：quant_data_20261104.db；历史手工副本不参与清理
_OWN = re.compile(r"^quant_data_(\d{8})\.db$")


def _table_count(path: str) -> int:
    conn = sqlite3.connect(path)
    try:
        return int(conn.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0])
    finally:
        conn.close()


def verify(path: str, expect_tables: Optional[int] = None) -> Dict:
    """校验一份备份：能打开 + integrity_check=ok + 表数量一致（三条都过才 ok）。"""
    out = {"path": str(path), "ok": False, "tables": 0, "expectedTables": expect_tables,
           "note": ""}
    if not os.path.isfile(path):
        out["note"] = "备份文件不存在"
        return out
    try:
        conn = sqlite3.connect(str(path))
        try:
            check = conn.execute("PRAGMA integrity_check").fetchone()[0]
            tables = int(conn.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0])
        finally:
            conn.close()
    except sqlite3.Error as exc:
        out["note"] = "打不开：%s: %s" % (type(exc).__name__, exc)
        return out
    out["tables"] = tables
    if str(check).lower() != "ok":
        out["note"] = "integrity_check=%s" % str(check)[:80]
        return out
    if expect_tables is not None and tables != int(expect_tables):
        out["note"] = "表数量不一致：备份 %d / 主库 %d" % (tables, int(expect_tables))
        return out
    out["ok"] = True
    return out


def _prune(backup_dir: Path, keep: int, output: List[str]) -> List[str]:
    """按文件名日期留最新 keep 份（只动 quant_data_YYYYMMDD.db）。"""
    files = []
    for p in backup_dir.glob("quant_data_*.db"):
        m = _OWN.match(p.name)
        if m:
            files.append((m.group(1), p))
    files.sort(reverse=True)                     # 日期新的在前
    dropped = []
    for _key, p in files[keep:]:
        try:
            p.unlink()
            dropped.append(p.name)
            output.append("  清理旧备份 %s" % p.name)
        except OSError as exc:
            output.append("  ✗ 清不掉 %s：%s" % (p.name, exc))
    return dropped


def backup(db_path: Optional[str] = None, backup_dir: Optional[str] = None,
           keep: int = KEEP, day: Optional[str] = None) -> Dict:
    """做一份当日备份并校验；同一天已有一份合格的 → 直接复用（幂等）。"""
    db = str(db_path or DEFAULT_DB)
    out_dir = Path(backup_dir or DEFAULT_DIR)
    out: Dict = {"version": VERSION, "source": db, "ok": False, "reused": False,
                 "path": None, "tables": 0, "bytes": 0, "pruned": [], "note": ""}
    if not os.path.isfile(db):
        out["note"] = "主库不存在：%s" % db
        return out

    expect_tables = _table_count(db)
    ymd = (day or datetime.now().strftime("%Y%m%d")).replace("-", "")[:8]
    target = out_dir / ("quant_data_%s.db" % ymd)
    out_dir.mkdir(parents=True, exist_ok=True)

    if target.exists():
        chk = verify(str(target), expect_tables)
        if chk["ok"]:
            out.update({"ok": True, "reused": True, "path": str(target),
                        "tables": chk["tables"], "bytes": target.stat().st_size,
                        "note": "当日备份已存在且校验通过，复用"})
            out["pruned"] = _prune(out_dir, keep, [])
            return out
        # 不合格的旧文件不删：改名留证，再重做一份
        bad = target.with_name(target.name.replace(".db", ".invalid-%s.db"
                                                   % datetime.now().strftime("%H%M%S")))
        try:
            os.replace(str(target), str(bad))
            out["note"] = "旧备份校验不过（%s），已改名留存 %s" % (chk["note"], bad.name)
        except OSError as exc:
            out["note"] = "旧备份校验不过且改不掉（%s）：%s" % (chk["note"], exc)
            return out

    tmp = target.with_name(target.name + ".tmp")
    try:
        if tmp.exists():
            tmp.unlink()
        src = sqlite3.connect(db)
        try:
            src.execute("VACUUM INTO ?", (str(tmp),))
        finally:
            src.close()
    except (sqlite3.Error, OSError) as exc:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        out["note"] = "VACUUM INTO 失败：%s: %s" % (type(exc).__name__, exc)
        return out

    chk = verify(str(tmp), expect_tables)
    if not chk["ok"]:
        out["note"] = "校验失败：%s" % chk["note"]
        try:
            tmp.unlink()
        except OSError:
            pass
        return out
    os.replace(str(tmp), str(target))
    out.update({"ok": True, "path": str(target), "tables": chk["tables"],
                "bytes": target.stat().st_size, "note": "VACUUM INTO 完成并通过校验"})
    lines: List[str] = []
    out["pruned"] = _prune(out_dir, keep, lines)
    out["pruneLog"] = lines
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="每日整库一致性备份（%s）" % VERSION)
    ap.add_argument("--db", default=None, help="主库路径（默认 data/quant_data.db）")
    ap.add_argument("--backup-dir", default=None, help="备份目录（默认 data/backup）")
    ap.add_argument("--keep", type=int, default=KEEP, help="保留份数（默认 7）")
    ap.add_argument("--date", default=None, help="把「今天」指定为某日 YYYY-MM-DD（测试用）")
    ap.add_argument("--json", action="store_true", help="机读输出")
    a = ap.parse_args(argv)

    res = backup(a.db, a.backup_dir, keep=int(a.keep), day=a.date)
    if a.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        if res["ok"]:
            print("[backup] 成功：%s（%d 张表，%.1f MB）%s"
                  % (res["path"], res["tables"], res["bytes"] / 1048576.0,
                     "（复用当日已有副本）" if res.get("reused") else ""))
        else:
            print("[backup] 失败：%s" % res.get("note"))
        for line in res.get("pruneLog") or []:
            print(line)
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
