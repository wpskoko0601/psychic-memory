# -*- coding: utf-8 -*-
"""retention.py —— 本机数据堆积的清理（retention-0.1.0，2026-10-26 巡检 #22）

问题
----
`data/cache/` 93MB（12 个 `quotes_YYYYMMDD.json`，每个约 7.8MB）、
`data/backup/` 13MB（三个整库副本），而且**只增不减** —— 没有任何地方写过"留几份"。
它们不影响正确性，但会让备份越来越慢、`du` 越来越难看，最后没人敢动。

为什么不按"删除超过 N 天的文件"
------------------------------
按时间删是最省事也最容易删错的：某天行情源坏了、缓存半个月没更新，
"超过 7 天就删"会把你**唯一**的那份也删掉。所以这里按**保留份数**：
按日期/修改时间排序，**留最新 N 份**，不论它们多老。宁多留，不误删。

安全边界（写死，不可配置）
--------------------------
· 只动规则表里写明的几类：`data/cache/signals/quotes_*.json`、
  `data/backup/quant_data_YYYYMMDD.db`（合格副本）与 `*.invalid-*.db`（失败留证，各算各的名额）、
  `_verify_work*` 自检工作区、`.tmp` PIT 构建临时产物、
  `logs/daily_YYYYMMDD.*` 与 `logs/orch_*.log`（retention-0.3.0 补）；
  其余路径**不在规则表里就一律不碰**；
· 永远不碰 `data/*.db` 主库、`reports/`、`kronos/`、`.venv/`、`node_modules/`；
  影子行情缓存 `data/cache/shadow/` **不在本文件管辖**——写入方
  shadow_pool.prune_shadow_cache 自带按日清理（默认留 5 天），两边不重复管。
· 默认 `--plan` 只算不删；`--apply` 才真的删，且删前逐条打印；
· 认不出日期的文件**跳过**（不猜），并在报告里点名；
· 目录类规则有**冷却时间**（默认 2 小时）：刚建/刚改过的工作区不动，
  免得把正在跑的自检现场删掉。

自检工作区为什么归这里管（2026-10-26 收尾时补）
----------------------------------------------
`verify_*.py` 系列每次运行都会在自己模块目录下建 `_verify_work/`，
把整库**复制一份**进去做篡改测试（audit / signals 各 43MB，其余各 13MB），
跑完不删。六个模块凑一次全量自检就是 **125MB**，而且没人会想起来清。
它们没有保留价值（下次自检原样重建），所以不是"留几份"，而是**整类清掉**；
唯一要防的是"正跑着被删"，靠 mtime 冷却解决。

用法
----
    python src/quant/data/retention.py            # 只算（默认），打印将删什么
    python src/quant/data/retention.py --apply    # 真删，打印释放量
    python src/quant/data/retention.py --keep 8   # 覆盖保留份数（quotes 类）
    python src/quant/data/retention.py --json     # 机读输出（给体检/审计用）
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import shutil
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional

RETENTION_VERSION = "retention-0.3.0"

ROOT = Path(__file__).resolve().parents[3]
DATA = ROOT / "data"

# (目录, 文件名 glob, 排序键, 默认保留份数, 人类说明)
# kind 缺省 = "files"（按 glob 找文件、按份数留）；"dirs" = 按名字找整目录、按年龄清。
RULES = [
    {"key": "quotes", "dir": DATA / "cache" / "signals", "glob": "quotes_*.json",
     "order": "date", "keep": 8,
     "what": "行情缓存（每天一份全市场快照）"},
    # 【2026-11-04 P0】保留份数 5 → 7：与 daily_backup.py 的 KEEP 必须同数，
    # 否则日备保留 7 份、这里只留 5 份，两边互相删，多出来的两份白做。
    # 【2026-11-13 修】glob 从 "*.db" 收窄成**只认合格副本**，与 daily_backup._OWN
    # （^quant_data_(\d{8})\.db$）同口径。旧写法把校验失败后改名留证的
    # `*.invalid-HHMMSS.db` 也算成一份备份，于是：
    #   ① 坏副本占掉恢复名额 —— 7 份里 1 份坏的 ⇒ 实际只有 6 份可用，两边都报成功；
    #   ② 更坏：invalid 是失败当时 os.replace 出来的，mtime=现在，比既有合格备份都新
    #      ⇒ 按 mtime 它排第一被留下，最旧的**合格**备份反被删。删好的、留坏的。
    # 坏副本另立一条规则（见 backup_invalid），不再混进恢复名额。
    {"key": "backup", "dir": DATA / "backup", "glob": "quant_data_????????.db",
     "order": "mtime", "keep": 7,
     "what": "整库备份副本（只数校验合格的）"},
    # 校验失败的备份：daily_backup 故意改名留证、自己从不删。它们**不是恢复副本**，
    # 但每份约 1GB，不管就无界增长。给个小名额：留最近两份够诊断，其余清掉。
    {"key": "backup_invalid", "dir": DATA / "backup",
     "glob": "quant_data_*.invalid-*.db", "order": "mtime", "keep": 2,
     "what": "校验失败的备份留证（非恢复副本，只留最近两份）"},
    {"key": "verifywork", "kind": "dirs", "dir": ROOT,
     "names": ["_verify_work", "_verify_work_*"],
     "scan": ["src", "scripts", "engine-data", "tests"],
     "exclude": (".venv", "node_modules", "kronos", ".git", "__pycache__"),
     "min_age_hours": 2, "keep": 0,
     "what": "自检工作区（每次自检重建的整库副本，跑完就没用）"},
    # PIT 历史成分构建的临时产物：公告附件、官方成分文件、抓取日志
    #   （构建器自己的两个缓存保留 —— 删了重跑要重新抓官网，WAF 退避很慢）
    {"key": "pitbuild", "dir": ROOT / ".tmp", "glob": "*",
     "order": "mtime", "keep": 0,
     "exclude": ("pit_notices_cache.json", "pit_harvest_cache.json"),
     "min_age_hours": 1,
     "what": "PIT历史成分构建的临时产物（公告附件/官方成分文件/抓取日志）"},
    # 【2026-11-23 体检补】按日命名的运行日志此前无任何保留上界（retention-0.2.0
    # 只管 quant.log 的轮转）。它们是行车记录仪，留够排查期即可，不无限攒。
    {"key": "logs_daily", "dir": ROOT / "logs", "glob": "daily_????????.*",
     "order": "date", "keep": 60,
     "what": "日更运行日志 daily_YYYYMMDD.log/.txt（约30个自然日）"},
    {"key": "logs_orch", "dir": ROOT / "logs", "glob": "orch_*.log",
     "order": "date", "keep": 90,
     "what": "编排器分步日志 orch_*_YYYYMMDD.log（约15个自然日）"},
]

_DATE_IN_NAME = re.compile(r"(\d{8})")


@dataclass
class Item:
    path: Path
    size: int
    order_key: str
    is_dir: bool = False


@dataclass
class Plan:
    key: str
    what: str
    keep: int
    total: int = 0
    total_bytes: int = 0
    drop: List[Item] = field(default_factory=list)
    skipped: List[str] = field(default_factory=list)
    freed: int = 0

    def to_dict(self) -> Dict[str, object]:
        return {
            "key": self.key, "what": self.what, "keep": self.keep,
            "total": self.total, "totalBytes": self.total_bytes,
            "dropCount": len(self.drop), "freedBytes": self.freed,
            "drop": [str(x.path.relative_to(ROOT)) for x in self.drop],
            "skipped": self.skipped,
        }


def _order_key(p: Path, how: str) -> Optional[str]:
    """排序键：date = 文件名里的 8 位日期（认不出就 None，不猜）；mtime = 修改时间。"""
    if how == "date":
        m = _DATE_IN_NAME.search(p.name)
        return m.group(1) if m else None
    try:
        return "%020d" % int(p.stat().st_mtime_ns)
    except OSError:
        return None


def _dir_size(p: Path) -> int:
    """整目录占用（递归；读不到的文件按 0 算，不让统计本身失败）。"""
    tot = 0
    for f in p.rglob("*"):
        try:
            if f.is_file():
                tot += f.stat().st_size
        except OSError:
            continue
    return tot


def _find_dirs(rule: Dict[str, object]) -> List[Path]:
    """按名字找目录，不跟进 exclude 里的子树（.venv/node_modules/kronos 永远不看）。"""
    names = [str(x) for x in rule.get("names") or []]      # type: ignore[union-attr]
    excl = {str(x) for x in (rule.get("exclude") or ())}   # type: ignore[arg-type]
    roots = [ROOT / str(s) for s in (rule.get("scan") or ["."])]   # type: ignore[union-attr]
    found: List[Path] = []
    for base in roots:
        if not base.is_dir():
            continue
        for dirpath, dirnames, _files in os.walk(str(base)):
            dirnames[:] = [d for d in dirnames if d not in excl]
            keep = []
            for d in dirnames:
                if any(fnmatch.fnmatch(d, nm) for nm in names):
                    found.append(Path(dirpath) / d)
                    # 不继续往里走：工作区里不会有嵌套的工作区
                else:
                    keep.append(d)
            dirnames[:] = keep
    return found


def plan_dirs(rule: Dict[str, object], keep: int = 0) -> Plan:
    """目录类规则：按 mtime 新的在前，留 keep 个，其余整个删。"""
    pl = Plan(key=str(rule["key"]), what=str(rule["what"]), keep=keep)
    min_age = float(rule.get("min_age_hours") or 0) * 3600.0   # type: ignore[arg-type]
    now = time.time()
    items: List[Item] = []
    for p in _find_dirs(rule):
        try:
            mtime = p.stat().st_mtime
        except OSError:
            continue
        if min_age > 0 and (now - mtime) < min_age:
            # 刚动过 ⇒ 可能正在跑，别动
            pl.skipped.append("%s（%.1f 小时内动过）" % (
                str(p.relative_to(ROOT)), (now - mtime) / 3600.0))
            continue
        items.append(Item(p, _dir_size(p), "%020d" % int(mtime * 1e9), is_dir=True))
    pl.total = len(items)
    pl.total_bytes = sum(x.size for x in items)
    items.sort(key=lambda x: x.order_key, reverse=True)   # 新的在前
    pl.drop = items[keep:]
    pl.freed = sum(x.size for x in pl.drop)
    return pl


def plan_rule(rule: Dict[str, object], keep: Optional[int] = None) -> Plan:
    d: Path = rule["dir"]                      # type: ignore[assignment]
    n = int(keep if keep is not None else rule["keep"])   # type: ignore[arg-type]
    if str(rule.get("kind") or "files") == "dirs":
        return plan_dirs(rule, n)
    pl = Plan(key=str(rule["key"]), what=str(rule["what"]), keep=n)
    if not d.is_dir():
        return pl
    excl = {str(x) for x in (rule.get("exclude") or ())}   # type: ignore[arg-type]
    min_age = float(rule.get("min_age_hours") or 0) * 3600.0   # type: ignore[arg-type]
    now = time.time()
    items: List[Item] = []
    for p in sorted(d.glob(str(rule["glob"]))):
        if not p.is_file():
            continue
        if p.name in excl:
            continue
        k = _order_key(p, str(rule["order"]))
        if k is None:
            pl.skipped.append(p.name)          # 认不出顺序 ⇒ 不参与排序，也就不删
            continue
        if min_age > 0:
            try:
                age_s = now - p.stat().st_mtime
            except OSError:
                continue
            if age_s < min_age:
                pl.skipped.append("%s（%.1f 小时内动过）" % (p.name, age_s / 3600.0))
                continue
        try:
            size = p.stat().st_size
        except OSError:
            continue
        items.append(Item(p, size, k))
    pl.total = len(items)
    pl.total_bytes = sum(x.size for x in items)
    items.sort(key=lambda x: x.order_key, reverse=True)   # 新的在前
    pl.drop = items[n:]
    pl.freed = sum(x.size for x in pl.drop)
    return pl


def build_plans(keep: Optional[int] = None) -> List[Plan]:
    return [plan_rule(r, keep if r["key"] == "quotes" else None) for r in RULES]


def apply_plans(plans: List[Plan]) -> int:
    """真删。逐条打印，任何一条失败都不中断（其余照删），返回失败数。"""
    bad = 0
    for pl in plans:
        for it in pl.drop:
            rel = it.path.relative_to(ROOT)
            try:
                if it.is_dir:
                    shutil.rmtree(str(it.path))
                else:
                    it.path.unlink()
                print("  删 %s（%.1f MB）" % (rel, it.size / 1048576.0))
            except OSError as exc:
                bad += 1
                print("  ✗ %s 删不掉：%s" % (rel, exc))
    return bad


def _fmt_mb(n: int) -> str:
    return "%.1f MB" % (n / 1048576.0)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="本机数据保留（%s）" % RETENTION_VERSION)
    ap.add_argument("--apply", action="store_true", help="真的删（默认只算不删）")
    ap.add_argument("--keep", type=int, default=None, help="行情缓存保留份数（默认 8）")
    ap.add_argument("--min-age-hours", type=float, default=None,
                    help="覆盖目录类规则的冷却时间（默认 2 小时；0 = 不看年龄，现在就跑）")
    ap.add_argument("--json", action="store_true", help="机读输出")
    a = ap.parse_args(argv)

    if a.min_age_hours is not None:
        for r in RULES:
            if str(r.get("kind") or "files") == "dirs":
                r["min_age_hours"] = a.min_age_hours

    plans = build_plans(a.keep)
    if a.json:
        print(json.dumps({"version": RETENTION_VERSION,
                          "apply": bool(a.apply),
                          "rules": [p.to_dict() for p in plans]},
                         ensure_ascii=False, indent=2))
    else:
        print("%s · %s" % (RETENTION_VERSION, "真删" if a.apply else "只算不删（加 --apply 才动手）"))
        print("-" * 78)
        for pl in plans:
            print("%-8s %s" % (pl.key, pl.what))
            print("         现有 %d 份 / %s · 保留 %d · 将删 %d 份 / %s"
                  % (pl.total, _fmt_mb(pl.total_bytes), pl.keep, len(pl.drop), _fmt_mb(pl.freed)))
            if pl.skipped:
                print("         跳过（认不出日期，不猜）：%s" % "、".join(pl.skipped[:5]))

    if not a.apply:
        return 0

    print("")
    bad = apply_plans(plans)
    freed = sum(p.freed for p in plans)
    print("")
    print("释放 %s%s" % (_fmt_mb(freed), "，%d 个删不掉" % bad if bad else ""))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
