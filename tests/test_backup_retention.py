# -*- coding: utf-8 -*-
"""备份保留不许把坏副本当恢复名额（2026-11-13）。

对着的真实缺陷
--------------
`daily_backup.py` 校验失败的备份会改名成 `quant_data_YYYYMMDD.invalid-HHMMSS.db`
**留证**（:135），它自己的 `_prune` 用 `_OWN = ^quant_data_(\\d{8})\\.db$` 只数合格副本。
但 `retention.py` 的 backup 规则原先是 `glob "*.db"` —— 坏副本也匹配，于是：

  ① 坏副本占掉一个恢复名额：7 份里 1 份坏的 ⇒ 实际只有 6 份可用，两边都报成功；
  ② 方向更坏：invalid 是失败当时 `os.replace` 出来的，mtime = 现在，比所有既有合格
     备份都新 ⇒ 按 mtime 排序它排第一被留下，最旧的**合格**备份反被删。删好的、留坏的。

本文件全程在 tmp_path 沙箱里造文件，**不碰生产 data/backup**（真删备份须甲方批准），
并在 teardown 核对生产目录指纹未变。
"""
import os
import re
import sys
from pathlib import Path

import pytest

from quant.data import daily_backup as dbk
from quant.data import retention as rt

PROD_BACKUP = rt.DATA / "backup"


def _fingerprint(d: Path):
    if not d.is_dir():
        return None
    return tuple(sorted((p.name, p.stat().st_size, int(p.stat().st_mtime))
                        for p in d.iterdir() if p.is_file()))


@pytest.fixture()
def bkdir(tmp_path):
    before = _fingerprint(PROD_BACKUP)
    d = tmp_path / "backup"
    d.mkdir()
    yield d
    assert _fingerprint(PROD_BACKUP) == before, "测试动了生产备份目录"


def _rule(key: str, d: Path) -> dict:
    """取**真实**规则（glob/keep/order 都用生产那份），只把目录换到沙箱。"""
    src = next(r for r in rt.RULES if r["key"] == key)
    return dict(src, dir=d)


def _mk(d: Path, name: str, mtime: float, size: int = 16) -> Path:
    p = d / name
    p.write_bytes(b"x" * size)
    os.utime(p, (mtime, mtime))
    return p


def _valid(d: Path, n: int, base: float = 1_700_000_000.0):
    """n 份合格副本，日期与 mtime 都递增（越新越大）。"""
    return [_mk(d, "quant_data_202611%02d.db" % (i + 1), base + i * 86400)
            for i in range(n)]


def _names(plan) -> set:
    return {it.path.name for it in plan.drop}


# ── ① 坏副本不占恢复名额 ────────────────────────────────────────────────
def test_坏副本不占恢复名额(bkdir):
    """7 份合格 + 1 份坏 ⇒ 合格那条规则必须数到 7、一份都不删。

    旧 glob "*.db" 会数到 8，于是把最旧的那份**合格**备份删掉 —— 恢复深度悄悄变 6。"""
    _valid(bkdir, 7)
    _mk(bkdir, "quant_data_20261105.invalid-171718.db", 1_700_000_000.0 - 10)
    pl = rt.plan_rule(_rule("backup", bkdir))
    assert pl.total == 7
    assert pl.drop == []


def test_新坏副本不许挤掉合格备份(bkdir):
    """缺陷②的具体形状：坏副本 mtime 最新（失败当时改名），合格副本都比它旧。

    旧写法按 mtime 留最新 7 份 ⇒ 坏副本排第一被留下，最旧的合格备份被删。
    断言的是**两条规则合起来的删除清单**里没有合格副本 —— plan 只算不删，
    所以拿 .exists() 断言是恒真的，必须看 drop。"""
    _valid(bkdir, 7, base=1_600_000_000.0)
    _mk(bkdir, "quant_data_20261108.invalid-120000.db", 1_900_000_000.0)
    plans = [rt.plan_rule(_rule(k, bkdir)) for k in ("backup", "backup_invalid")]
    assert plans[0].total == 7
    dropped = set().union(*(_names(pl) for pl in plans))
    assert not any(re.fullmatch(r"quant_data_\d{8}\.db", n) for n in dropped), \
        "坏副本把合格备份挤出了恢复名额：%s" % sorted(dropped)


def test_旧glob确实会删好留坏(bkdir):
    """把缺陷钉成可复现的反例：同一批文件，旧 glob 会删掉一份合格备份。

    这条不是测新代码，是证明「改 glob」不是等价变换 —— 旧行为真的有害。"""
    _valid(bkdir, 7, base=1_600_000_000.0)
    _mk(bkdir, "quant_data_20261108.invalid-120000.db", 1_900_000_000.0)
    old = dict(_rule("backup", bkdir), glob="*.db")
    dropped = _names(rt.plan_rule(old))
    assert dropped, "旧 glob 应当删掉一份（否则本反例不成立）"
    assert all(re.fullmatch(r"quant_data_\d{8}\.db", n) for n in dropped), \
        "旧 glob 删掉的必须是合格副本，才叫「删好的、留坏的」"


# ── 口径必须与 daily_backup 一致 ────────────────────────────────────────
def test_两条规则与daily_backup同口径(bkdir):
    """retention 认的合格副本集合，必须与 daily_backup._OWN 认的完全一致。

    两边各写一个口径就是第二份真相：日备留 7 份、清理按另一个集合数，互相删。"""
    _valid(bkdir, 3)
    _mk(bkdir, "quant_data_20261105.invalid-171718.db", 1_700_000_000.0)
    _mk(bkdir, "quant_data_20261105.db.tmp", 1_700_000_000.0)
    _mk(bkdir, "_deploy_legacy_20261018.html", 1_700_000_000.0)
    matched = {p.name for p in bkdir.glob(str(_rule("backup", bkdir)["glob"]))}
    owned = {p.name for p in bkdir.iterdir() if dbk._OWN.match(p.name)}
    assert matched == owned
    assert "quant_data_20261105.invalid-171718.db" not in matched


def test_保留份数与daily_backup_KEEP同数():
    """规则表注释写着「必须同数」，那就用断言锁住，别只写在注释里。"""
    rule = next(r for r in rt.RULES if r["key"] == "backup")
    assert rule["keep"] == dbk.KEEP


# ── 坏副本留证要有界，但不能混进恢复名额 ────────────────────────────────
def test_坏副本留证有界(bkdir):
    """daily_backup 故意不删 invalid（留证），retention 若也不管就无界增长（每份约 1GB）。

    小名额：留最近两份够诊断，其余清掉。"""
    bads = [_mk(bkdir, "quant_data_202611%02d.invalid-120000.db" % (i + 1),
                1_700_000_000.0 + i * 86400) for i in range(5)]
    pl = rt.plan_rule(_rule("backup_invalid", bkdir))
    assert pl.total == 5
    assert _names(pl) == {p.name for p in bads[:3]}      # 删最旧 3 份
    # 留下的 = 全集 − 删除清单（plan 只算不删，不能拿 iterdir 当「留下」）
    assert {p.name for p in bads} - _names(pl) == {p.name for p in bads[3:]}


def test_坏副本规则不碰合格备份(bkdir):
    """两条规则各管各的：invalid 那条不许把合格副本算进去。"""
    _valid(bkdir, 3)
    _mk(bkdir, "quant_data_20261105.invalid-171718.db", 1_700_000_000.0)
    pl = rt.plan_rule(_rule("backup_invalid", bkdir))
    assert pl.total == 1
    assert all(".invalid-" in it.path.name for it in pl.drop)


def test_合格副本超名额仍留最新(bkdir):
    """收窄 glob 不许把正常的「留最新 N 份」弄坏。"""
    ps = _valid(bkdir, 9)
    pl = rt.plan_rule(_rule("backup", bkdir))
    assert pl.total == 9
    assert _names(pl) == {p.name for p in ps[:2]}        # 删最旧 2 份


def test_沙箱外一律不碰(bkdir):
    """规则表之外的文件（主库、报告、html 留证）不在任何 glob 里 ⇒ 一份都不进删除清单。"""
    for n in ("_deploy_legacy_20261018.html", "quant_data.db", "notes.md"):
        _mk(bkdir, n, 1_700_000_000.0)
    for key in ("backup", "backup_invalid"):
        pl = rt.plan_rule(_rule(key, bkdir))
        assert pl.total == 0 and pl.drop == []