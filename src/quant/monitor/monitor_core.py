# -*- coding: utf-8 -*-
"""监控与对账层 · 核心算法。

一句话说明它干了什么：
    核对系统内部三者是否一致——
      1. 信号名单 ↔ 数据快照版本（signal_run 用的快照到底存不存在、对没对上）；
      2. 模拟成交 ↔ 信号名单（portfolio_run 指向的信号名单是否存在、单里的 code 是否在名单里）；
      3. 各层心跳（数据层 / 信号层 / 组合层在该交易日是否都有运行记录）。
    产出：每日对账摘要 + 差异清单 + 心跳，全部落库，同输入幂等。

三条纪律（写在代码里而不是注释里）：
  · 口径：只对系统内部，不对券商流水——本阶段没有真实成交，不存在账户流水可对。
  · 分级：block=硬矛盾（名单用的快照不存在、成交指向不存在的名单）；warn=降级/存疑；
         info=演练/说明性差异（例如回撤减仓演练单没有对应信号名单，是刻意为之）。
  · 幂等：rec_id 与对账指纹都由内容推导，同样的输入重跑得到同一份结果，不新增。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import sqlite3
from dataclasses import dataclass, field
from typing import Dict, List, Optional

import monitor_env
import monitor_store as store

monitor_env.ensure_paths()
import signal_pipeline as sp             # noqa: E402
import signal_store as sstore            # noqa: E402

CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))

SEV_BLOCK = "block"
SEV_WARN = "warn"
SEV_INFO = "info"

CUT_PREFIX = "cut:"                     # 回撤减仓演练的 signal_id 前缀（刻意不对应信号名单）
HOLD_PREFIX = "hold:"                   # 持有到期轮出的 signal_id 前缀（也不对应信号名单）


class MonitorError(Exception):
    """监控层通用异常。"""


@dataclass
class Diff:
    """一条差异。"""
    diff_type: str
    severity: str
    ref_id: Optional[str]
    detail: str

    def to_dict(self) -> Dict:
        return {"diff_type": self.diff_type, "severity": self.severity,
                "ref_id": self.ref_id, "detail": self.detail}


@dataclass
class Heartbeat:
    """一层一个交易日的运行心跳。"""
    layer: str
    trade_date: str
    status: str                       # ok / missing / skip
    last_record_id: Optional[str]
    detail: str

    def to_dict(self) -> Dict:
        return {"layer": self.layer, "trade_date": self.trade_date,
                "status": self.status, "last_record_id": self.last_record_id,
                "detail": self.detail}


@dataclass
class ReconResult:
    """一次「每日内部对账」的完整结果。"""
    rec_id: str
    trade_date: str
    reused: bool
    fingerprint: str
    diffs: List[Diff]
    heartbeats: List[Heartbeat]

    def block_count(self) -> int:
        return sum(1 for d in self.diffs if d.severity == SEV_BLOCK)

    def warn_count(self) -> int:
        return sum(1 for d in self.diffs if d.severity == SEV_WARN)

    def info_count(self) -> int:
        return sum(1 for d in self.diffs if d.severity == SEV_INFO)

    def heartbeat_ok(self) -> bool:
        """只有 missing 算缺；skip 表示「本来就不该有」（非交易日、能力未接入）。"""
        return all(h.status != "missing" for h in self.heartbeats)

    def brief(self) -> str:
        return ("交易日 %s：差异 %d 条（block %d / warn %d / info %d），"
                "心跳 %d 层 %s"
                % (self.trade_date, len(self.diffs), self.block_count(),
                   self.warn_count(), self.info_count(), len(self.heartbeats),
                   "全部正常" if self.heartbeat_ok() else "有缺失"))


def recon_fingerprint(trade_date: str, diffs: List[Diff],
                      heartbeats: List[Heartbeat]) -> str:
    """对账指纹：只由输入内容决定，所以同输入连跑两次一致。"""
    payload = {
        "trade_date": trade_date,
        "diffs": [[d.diff_type, d.severity, d.ref_id, d.detail] for d in diffs],
        "heartbeats": [[h.layer, h.trade_date, h.status, h.last_record_id, h.detail]
                       for h in heartbeats],
        "version": monitor_env.MONITOR_VERSION,
    }
    return "md5:" + hashlib.md5(
        json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()


# ---------------------------------------------------------------------------
# 差异检查（对账规则都写成代码）
# ---------------------------------------------------------------------------
def data_layer_enabled() -> bool:
    """数据层快照能力是否真的接上了（看 qs.py data 的 implemented 标志）。

    `data_snapshot` 为空有两种成因，含义完全相反：
      a) 能力还没实现（qs.py data 仍是骨架，impl=None）→ 已知缺口，不是当日故障；
      b) 实现了但当天没跑 → 真缺失，必须红。
    混为一谈的后果就是每天挂三条红字，喊久了没人当回事（狼来了）。
    判据取「代码登记表」这个硬事实，不去猜「表里有没有历史行」。

    ⚠️ 读不到登记表时按「已实现」从严处理：宁可多报，也不许把真缺失洗成信息。
    """
    try:
        from quant.cli import registry
        spec = registry.find("data")
        return bool(spec and spec.implemented)
    except Exception:
        return True


# 【2026-10-26 巡检 #20】这段文案原来写死"data_snapshot 表从未写入" —— 巡检 #15 之后
# 这句话已经**不成立**（`daily_snapshot.py from-db` 已接进 auto_daily，表里有行）。
# 判据里带一句会过期的断言，就是在制造下一个"看起来有据、其实早就不对"的红字。
# 现在只陈述**当前仍然成立**的事实：`qs.py data` 这条命令还是骨架；
# 快照有没有落地，去查 data_snapshot 表，不在文案里下结论。
DATA_LAYER_TODO = ("数据层快照能力未在 CLI 登记（qs.py data 的 implemented=False）："
                   "快照是否真的落库看 data_snapshot 表，别拿这句话当结论。")


def _check_signal_vs_snapshot(conn: sqlite3.Connection, trade_date: str,
                              diffs: List[Diff]) -> None:
    """信号名单 ↔ 数据快照：名单声称用的快照版本必须真的存在。"""
    runs = sstore.run_rows_by_date(conn, trade_date) or []
    if not runs:
        return
    for run in runs:
        run_id = str(run["run_id"])
        snap_id = run["data_snapshot_id"]
        version_tag = str(run["data_version_tag"] or "")
        if snap_id and not _snapshot_exists(conn, str(snap_id)):
            diffs.append(Diff(
                "missing_snapshot", SEV_BLOCK, run_id,
                "信号名单 %s 声称使用数据快照 %s，但 data_snapshot 表里没有这个版本。"
                % (run_id, snap_id)))
            continue
        if version_tag.startswith("dv-") and not version_tag.startswith("dv-none:"):
            want = version_tag[3:]
            if want and not _snapshot_exists(conn, want):
                diffs.append(Diff(
                    "version_mismatch", SEV_BLOCK, run_id,
                    "信号名单 %s 的数据版本标记 %s 指向不存在的快照 %s。"
                    % (run_id, version_tag, want)))
        elif version_tag.startswith("dv-none:"):
            if not data_layer_enabled():
                # 能力没接上时的 dv-none 是必然结果，记 info（看得见、但不算告警）
                diffs.append(Diff(
                    "degraded_data", SEV_INFO, run_id,
                    "信号名单 %s 的数据版本是降级标记 %s。%s"
                    % (run_id, version_tag, DATA_LAYER_TODO)))
            else:
                # 【2026-11-09 修】旧文案写「通常意味着当天取不到真实行情、用了离线/缓存」——
                #   实测 11-04~11-06 的 signal_run.data_source 全是 sina:http-daily（真行情），
                #   缺的只是 **data_snapshot 登记**。旧文案把排查往「行情降级」带，是错的。
                #   ⇒ 改成把真实行情源查出来一起报，让告警自带可核对的真值。
                ds = "未登记"
                try:
                    _r = conn.execute(
                        "SELECT data_source FROM signal_run WHERE run_id = ?", (run_id,)).fetchone()
                    if _r is not None and _r[0]:
                        ds = str(_r[0])
                except Exception:                 # noqa: BLE001 —— 查不到不影响告警本身
                    ds = "查询失败"
                diffs.append(Diff(
                    "degraded_data", SEV_WARN, run_id,
                    "信号名单 %s 的数据版本是降级标记 %s：当日**数据层快照未登记**"
                    "（data_snapshot 无当日行）。行情源=%s —— 缺的是快照登记，"
                    "不是行情降级；排查请查 snapshot 步骤与 data 层心跳。" % (run_id, version_tag, ds)))


def _check_portfolio_vs_signal(conn: sqlite3.Connection, trade_date: str,
                               diffs: List[Diff]) -> None:
    """模拟成交 ↔ 信号名单：计划指向的信号名单必须存在，单里的 code 必须在名单里。"""
    plans = _portfolio_runs(conn, trade_date)
    if not plans:
        return
    for plan in plans:
        plan_id = str(plan["plan_id"])
        signal_id = str(plan["signal_run_id"])
        if signal_id.startswith(CUT_PREFIX):
            diffs.append(Diff(
                "exercise_plan", SEV_INFO, plan_id,
                "计划 %s 是回撤减仓演练（信号 %s），刻意不对应任何信号名单，跳过名单核对。"
                % (plan_id, signal_id)))
            continue
        if signal_id.startswith(HOLD_PREFIX):
            diffs.append(Diff(
                "hold_expiry_plan", SEV_INFO, plan_id,
                "计划 %s 是持有到期轮出（信号 %s），卖单不对应当日信号名单，跳过名单核对。"
                % (plan_id, signal_id)))
            continue
        run = sstore.run_by_id(conn, signal_id)
        if run is None:
            diffs.append(Diff(
                "orphan_order", SEV_BLOCK, plan_id,
                "组合计划 %s 指向的信号名单 %s 在 signal_run 表里不存在（孤儿单）。"
                % (plan_id, signal_id)))
            continue
        codes_in_signal = {str(r["code"]) for r in sstore.run_rows(conn, signal_id)}
        for o in _plan_orders(conn, plan_id):
            if str(o["code"]) not in codes_in_signal:
                diffs.append(Diff(
                    "code_not_in_signal", SEV_WARN, plan_id,
                    "计划 %s 的买入 %s 不在信号名单 %s 的候选里（名单依据与成交内容对不上）。"
                    % (plan_id, o["code"], signal_id)))


def _check_heartbeats(conn: sqlite3.Connection, trade_date: str,
                      heartbeats: List[Heartbeat]) -> None:
    """心跳：该交易日各层是否都有运行记录；非交易日整日跳过。"""
    if not _is_open_day(conn, trade_date):
        for layer in ("data", "signal", "portfolio"):
            heartbeats.append(Heartbeat(
                layer, trade_date, "skip", None,
                "%s 不是交易日，各层无运行要求。" % trade_date))
        return
    # 数据层：快照或日历记录都算有心跳
    latest_snap = conn.execute(
        "SELECT snapshot_id FROM data_snapshot WHERE trade_date = ? "
        "ORDER BY captured_at DESC LIMIT 1", (trade_date,)).fetchone()
    if latest_snap is not None:
        heartbeats.append(Heartbeat("data", trade_date, "ok",
                                    str(latest_snap["snapshot_id"]),
                                    "数据层该日有快照。"))
    elif not data_layer_enabled():
        # 没实现快照能力 → 这一天要求不出快照，记 skip 而不是 missing
        heartbeats.append(Heartbeat("data", trade_date, "skip", None, DATA_LAYER_TODO))
    else:
        heartbeats.append(Heartbeat(
            "data", trade_date, "missing", None,
            "数据层该交易日没有 data_snapshot 记录（未生成快照）。"))
    # 信号层
    runs = sstore.run_rows_by_date(conn, trade_date) or []
    if runs:
        heartbeats.append(Heartbeat("signal", trade_date, "ok", str(runs[0]["run_id"]),
                                    "信号层该日有 %d 条运行记录。" % len(runs)))
    else:
        heartbeats.append(Heartbeat("signal", trade_date, "missing", None,
                                    "信号层该交易日没有 signal_run 记录。"))
    # 组合层
    plans = _portfolio_runs(conn, trade_date)
    if plans:
        heartbeats.append(Heartbeat("portfolio", trade_date, "ok",
                                    str(plans[0]["plan_id"]),
                                    "组合层该日有 %d 条计划记录。" % len(plans)))
    else:
        heartbeats.append(Heartbeat("portfolio", trade_date, "missing", None,
                                    "组合层该交易日没有 portfolio_run 记录。"))
    # 模拟层：simulation_daily 有该日净值行算有心跳
    # （2026-11-18 补：模拟盘是个人跟投的核心，缺席必须可见）
    try:
        sim_row = conn.execute(
            "SELECT run_id FROM simulation_daily WHERE trade_date = ? "
            "ORDER BY trade_date DESC LIMIT 1", (trade_date,)).fetchone()
    except Exception:
        sim_row = None
    if sim_row is not None:
        heartbeats.append(Heartbeat("simulation", trade_date, "ok",
                                    str(sim_row["run_id"]),
                                    "模拟层该日有净值记录。"))
    else:
        heartbeats.append(Heartbeat(
            "simulation", trade_date, "missing", None,
            "模拟层该交易日没有 simulation_daily 净值记录（未跑模拟）。"))


# ---------------------------------------------------------------------------
# 辅助查询
# ---------------------------------------------------------------------------
def _resolve_day(conn: sqlite3.Connection, trade_date: Optional[str]) -> str:
    """定交易日：不给 = 最近交易日；给了 = 按日历校验（允许非交易日，供心跳 skip）。"""
    if not trade_date:
        return sp.resolve_trade_date(conn)
    text = str(trade_date).strip()[:10]
    import re
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", text):
        raise MonitorError("日期格式应为 YYYY-MM-DD：%s" % trade_date)
    lo, hi = sp.calendar_bounds(conn)
    if not lo:
        raise MonitorError("交易日历表是空的：先跑一次数据层再来。")
    if text < lo or text > hi:
        raise MonitorError("%s 不在交易日历覆盖范围（%s ~ %s）内。"
                           % (text, lo, hi))
    return text


def _snapshot_exists(conn: sqlite3.Connection, snapshot_id: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM data_snapshot WHERE snapshot_id = ?",
        (str(snapshot_id),)).fetchone() is not None


def _is_open_day(conn: sqlite3.Connection, trade_date: str) -> bool:
    row = conn.execute(
        "SELECT is_open FROM trade_calendar WHERE exchange = 'SSE' AND cal_date = ?",
        (str(trade_date),)).fetchone()
    return bool(row and row["is_open"])


def _portfolio_runs(conn: sqlite3.Connection, trade_date: str) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM portfolio_run WHERE trade_date = ? ORDER BY created_at",
        (str(trade_date),)).fetchall()


def _plan_orders(conn: sqlite3.Connection, plan_id: str) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM portfolio_order WHERE plan_id = ? AND side = 'buy'",
        (str(plan_id),)).fetchall()


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def run_reconciliation(trade_date: Optional[str] = None, *,
                       cfg: Optional[dict] = None, db: Optional[str] = None,
                       quiet: bool = False) -> ReconResult:
    """跑一次「每日内部对账」并落库，返回结果。

    trade_date 不填 = 最近一个交易日；显式给日期时允许非交易日（心跳整体 skip，
    用于「今天休市没数据」的正常检查）。幂等：同交易日同内容重跑复用已有记录。
    """
    cfg = cfg if cfg is not None else monitor_env.load_cfg()
    db_path = monitor_env.resolve_db(cfg, db)
    conn = store.connect(db_path)
    try:
        store.init_schema(conn)
        sstore.init_schema(conn)             # 同一个库文件：也要能读信号表
        day = _resolve_day(conn, trade_date)

        diffs: List[Diff] = []
        heartbeats: List[Heartbeat] = []
        _check_signal_vs_snapshot(conn, day, diffs)
        _check_portfolio_vs_signal(conn, day, diffs)
        _check_heartbeats(conn, day, heartbeats)

        fp = recon_fingerprint(day, diffs, heartbeats)
        rec_id = "rec-%s-%s" % (day.replace("-", ""), fp[4:16])
        meta = {
            "rec_id": rec_id, "trade_date": day,
            "run_at": dt.datetime.now(CAPTURED_TZ).replace(microsecond=0).isoformat(),
            "monitor_version": monitor_env.MONITOR_VERSION,
            "fingerprint": fp,
            "diff_count": len(diffs),
            "block_count": sum(1 for d in diffs if d.severity == SEV_BLOCK),
            "warn_count": sum(1 for d in diffs if d.severity == SEV_WARN),
            "info_count": sum(1 for d in diffs if d.severity == SEV_INFO),
            # 与 ReconResult.heartbeat_ok() 同一口径（只认 missing；skip 本来就不该有）
            "heartbeat_ok": 1 if all(h.status != "missing" for h in heartbeats) else 0,
            "note": "系统内部对账：信号名单↔数据快照、模拟成交↔信号名单、各层心跳",
        }
        diff_rows = [{**d.to_dict(), "rec_id": rec_id, "trade_date": day}
                     for d in diffs]
        hb_rows = [{**h.to_dict()} for h in heartbeats]
        rec_id, reused = store.save_rec(conn, meta, diff_rows, hb_rows)
        return ReconResult(rec_id=rec_id, trade_date=day, reused=reused,
                           fingerprint=fp, diffs=diffs, heartbeats=heartbeats)
    finally:
        conn.close()


def load_result(conn: sqlite3.Connection, rec_id: str) -> ReconResult:
    """把已落库的对账结果读回成 ReconResult（show 用）。"""
    rec = conn.execute(
        "SELECT * FROM reconciliation WHERE rec_id = ?", (str(rec_id),)).fetchone()
    if rec is None:
        raise MonitorError("没有这个对账记录：%s" % rec_id)
    diffs = [Diff(str(r["diff_type"]), str(r["severity"]), r["ref_id"],
                  str(r["detail"]))
             for r in store.rec_diffs(conn, rec_id)]
    heartbeats = [Heartbeat(str(h["layer"]), str(h["trade_date"]),
                           str(h["status"]), h["last_record_id"], str(h["detail"]))
                  for h in store.rec_heartbeats(conn, trade_date=rec["trade_date"])]
    return ReconResult(rec_id=rec_id, trade_date=str(rec["trade_date"]),
                       reused=True, fingerprint=str(rec["fingerprint"]),
                       diffs=diffs, heartbeats=heartbeats)
