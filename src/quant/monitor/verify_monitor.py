# -*- coding: utf-8 -*-
"""监控与对账层自检（一条判据一个 PASS/FAIL，退出码 0/1）。

判据清单：
  M1  对账口径正确：三层全部一致的正常场景 → 0 条 block、0 条 warn
  M2  孤儿信号检出：名单指向不存在的快照 → missing_snapshot（block）
  M3  孤儿成交检出：组合计划指向不存在的信号名单 → orphan_order（block）
  M4  名单外成交检出：买入 code 不在信号名单 → code_not_in_signal（warn）
  M5  降级数据检出：dv-none 标记 → degraded_data（warn）
  M6  演练计划识别：cut: 前缀计划 → exercise_plan（info），且不误报 block
  M7  心跳正确性：交易日三层心跳齐全；非交易日整体 skip
  M8  幂等：同输入连跑两次 → 第二次复用记录、库行数不变
  M9  命令行冒烟：qs.py monitor --action run / list 退出码 0
  M10 落库可读回：reconciliation / diff / heartbeat 三表有数据，show 能读回
  M11 ★数据层开关双向：未接入 → degraded_data 记 info + data 心跳 skip（heartbeat_ok 真）；
      已接入 → 同一条变 warn + 心跳 missing（heartbeat_ok 假）。防「狼来了」与「洗白」两头

自检环境与前两层一致：复制主库进工作区，清空信号层/组合层/数据快照/monitor 历史表，
保证「本次应只有 N 条记录」的判定干净。
"""

from __future__ import annotations

import argparse
import contextlib
import os
import shutil
import sqlite3
import subprocess
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import monitor_env
import monitor_store as store
import monitor_core as mc

PROJECT_ROOT = monitor_env.PROJECT_ROOT
MAIN_DB = os.path.join(str(PROJECT_ROOT), "data", "quant_data.db")
QS_PY = os.path.join(str(PROJECT_ROOT), "qs.py")
TRADE_DAY = "2026-09-30"

# 对账引用的各表（自检开始时会清空）
RESET_TABLES = (
    "reconciliation_diff", "reconciliation", "monitor_heartbeat",
    "portfolio_order", "portfolio_holding", "risk_event", "portfolio_run",
    "signal_factor_value", "signal_row", "signal_run",
    "artifact_snapshot_link", "snapshot_manifest", "data_snapshot",
)


class Context:
    """一次自检运行的全部环境。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "quant_data.db")
        self.notes = []
        self._prepare_db()

    def _prepare_db(self):
        os.makedirs(self.run_dir, exist_ok=True)
        if os.path.isfile(MAIN_DB):
            shutil.copy2(MAIN_DB, self.db_path)
            conn = store.connect(self.db_path)
            try:
                store.init_schema(conn)
                for t in RESET_TABLES:
                    conn.execute("DELETE FROM %s" % t)
                conn.commit()
            finally:
                conn.close()
            self.notes.append("自检库是项目库的副本（含真实交易日历）：%s；"
                              "信号/组合/数据快照/monitor 历史记录已清空" % MAIN_DB)
            return
        self.notes.append("项目库不存在，改为在自检目录里现建日历（离线源）")
        conn = store.connect(self.db_path)
        try:
            store.init_schema(conn)
            import signal_store as sstore
            sstore.init_schema(conn)
            import trade_calendar as tcal
            tcal.init_schema(conn)
            tcal.sync_calendar(conn, "2024-01-01", "2026-12-31")
        finally:
            conn.close()

    def connect(self):
        return store.connect(self.db_path)


class Checker:
    """一条判据跑一遍，输出 [PASS]/[FAIL]，最后汇总。"""

    def __init__(self):
        self.passed: list[str] = []
        self.failed: list[str] = []

    def run(self, name: str, title: str, fn):
        try:
            ok, details = fn()
        except Exception as exc:                       # noqa: BLE001
            ok, details = False, ["自检本身抛异常：%s: %s" % (type(exc).__name__, exc)]
        print("")
        print("[%s] %s" % ("PASS" if ok else "FAIL", title))
        for line in details:
            print("       %s" % line)
        (self.passed if ok else self.failed).append(name)

    def summary(self):
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (
            len(self.passed) + len(self.failed), len(self.passed), len(self.failed)))
        if self.failed:
            print("  未通过：%s" % "、".join(self.failed))
        print("=" * 72)
        return len(self.failed) == 0


# ---------------------------------------------------------------------------
# 夹具：直接向自检库写三类数据（快照 / 信号名单 / 组合计划），覆盖各差异场景
# ---------------------------------------------------------------------------
def _seed_snapshot(ctx, snap_id: str) -> None:
    conn = ctx.connect()
    try:
        conn.execute(
            "INSERT INTO data_snapshot (snapshot_id, trade_date, captured_at, source, "
            "item_count, row_count, checksum, blob_root, note, created_at) "
            "VALUES (?, ?, ?, ?, 0, 0, 'seed', NULL, '自检夹具', ?)",
            (snap_id, TRADE_DAY, "2026-09-30T15:00:00+08:00", "fixture",
             "2026-09-30T15:00:00+08:00"))
        conn.commit()
    finally:
        conn.close()


def _seed_signal_run(ctx, run_id: str, *, snap_id=None, version_tag=None,
                     codes=None) -> None:
    conn = ctx.connect()
    try:
        import signal_store as sstore
        sstore.init_schema(conn)
        tag = version_tag or ("dv-%s" % snap_id if snap_id else "dv-none:seed")
        codes = codes or ["600001", "600002"]
        rows = []
        for i, code in enumerate(codes, start=1):
            rows.append({
                "run_id": run_id, "trade_date": TRADE_DAY,
                "signal_version": "signal-0.1.0", "data_version_tag": tag,
                "created_at": "2026-09-30T15:00:00+08:00",
                "code": code, "name": "自检%s" % code, "close": 10.0 + i,
                "pct_chg": 1.0, "factors_json": "{}", "score": 0.9 - i * 0.01,
                "rank": i, "signal_type": "LONG_CANDIDATE", "tradable": 1,
                "untradable_code": None, "untradable_reason": None,
                "reason": "自检夹具：候选", "factor_values": [],
            })
        sstore.save_run(conn, {
            "run_id": run_id, "trade_date": TRADE_DAY,
            "created_at": "2026-09-30T15:00:00+08:00",
            "signal_version": "signal-0.1.0",
            "data_snapshot_id": snap_id, "data_version_tag": tag,
            "data_source": "fixture", "is_realtime": 0,
            "universe_size": len(rows), "row_count": len(rows),
            "fingerprint": "md5:%s" % run_id,
            "config_fingerprint": "sha256:%s" % run_id,
            "as_of_policy": "close-of-trade-date", "note": "自检夹具",
        }, rows, [])
        conn.commit()
    finally:
        conn.close()


def _seed_portfolio_plan(ctx, plan_id: str, *, signal_run_id: str,
                         buy_codes=()) -> None:
    conn = ctx.connect()
    try:
        conn.execute(
            "INSERT INTO portfolio_run (plan_id, trade_date, created_at, "
            "portfolio_version, signal_run_id, snapshot_version, cash, position_cap, "
            "total_pos_cap, fee_rate, min_fee, drawdown_line, cut_ratio, target_count, "
            "order_count, buy_count, sell_count, used_amount, cash_left, "
            "risk_event_count, fingerprint, config_fingerprint, note) "
            "VALUES (?, ?, ?, 'portfolio-0.1.0', ?, 'dv-x', 100000, 0.1, 0.8, "
            "0.0003, 5, 0.08, 0.5, ?, ?, ?, 0, 1000, 99000, 0, 'md5:x', 'sha256:x', '自检夹具')",
            (plan_id, TRADE_DAY, "2026-09-30T15:00:00+08:00", signal_run_id,
             len(buy_codes), len(buy_codes), len(buy_codes)))
        for i, code in enumerate(buy_codes):
            conn.execute(
                "INSERT INTO portfolio_order (plan_id, trade_date, signal_id, "
                "snapshot_version, code, side, shares, ref_price, amount, fee, reason) "
                "VALUES (?, ?, ?, 'dv-x', ?, 'buy', 100, 10.0, 1000.0, 5.0, '自检夹具')",
                (plan_id, TRADE_DAY, signal_run_id, code))
        conn.commit()
    finally:
        conn.close()


def _build_full_fixture(ctx) -> None:
    """造一套覆盖全部差异场景的夹具（每个场景单独一个 run / plan）。"""
    _seed_snapshot(ctx, "20260930-150000")
    # 正常：名单↔快照↔成交全对上
    _seed_signal_run(ctx, "sg-ok-0001", snap_id="20260930-150000",
                     version_tag="dv-20260930-150000",
                     codes=["600001", "600002"])
    _seed_portfolio_plan(ctx, "pf-ok-0001", signal_run_id="sg-ok-0001",
                         buy_codes=["600001"])
    # 孤儿信号：名单指向不存在的快照（id 格式合法但表里没有）
    _seed_signal_run(ctx, "sg-orphansnap-0001", snap_id="20260930-999999",
                     version_tag="dv-20260930-999999", codes=["600003"])
    # 降级数据：dv-none 标记
    _seed_signal_run(ctx, "sg-degraded-0001", version_tag="dv-none:seed",
                     codes=["600004"])
    # 孤儿成交：计划指向不存在的名单
    _seed_portfolio_plan(ctx, "pf-orphan-0001", signal_run_id="sg-no-such-0001",
                         buy_codes=["600005"])
    # 名单外成交：计划指向真实名单但买了个不在名单里的 code
    _seed_portfolio_plan(ctx, "pf-notinsig-0001", signal_run_id="sg-ok-0001",
                         buy_codes=["999999"])
    # 演练计划：cut 前缀
    _seed_portfolio_plan(ctx, "pf-cut-0001", signal_run_id="cut:2026-09-30",
                         buy_codes=["600006"])


def _run_recon(ctx, date=TRADE_DAY):
    """在自检库上跑一次对账。

    ⚠️ 日期必须钉死在夹具交易日（TRADE_DAY），**不能**用默认的「最近交易日」：
    夹具固定造在 2026-09-30，而 run_reconciliation(None) 解析的是「跑自检那天的
    最近交易日」。写这份自检时最近交易日恰好就是 09-30，所以当时全绿；真到
    2026-10-16 再跑，对账就跑去查 10-16，夹具里的孤儿信号/孤儿单/降级数据一条
    都看不见 —— M2~M7、M9、M10 全红，而 M1 反而「假通过」（两边都空，
    自然 0 条 block / 0 条 warn）。这是一枚随时间推移必然引爆的定时炸弹，
    2026-10-16 修：把日期定死，跑哪一天都一样。
    """
    return mc.run_reconciliation(date, cfg={}, db=ctx.db_path, quiet=True)


@contextlib.contextmanager
def _data_layer(flag):
    """临时把「数据层快照能力是否已接入」扳到指定值。

    夹具里的 dv-none / 无快照在两种设定下含义相反（见 mc.data_layer_enabled），
    判据必须两边都测，否则只是在验证自己想让它是真的那个分支。
    """
    old = mc.data_layer_enabled
    mc.data_layer_enabled = lambda: bool(flag)
    try:
        yield
    finally:
        mc.data_layer_enabled = old


def _count(ctx, table: str) -> int:
    conn = ctx.connect()
    try:
        return store.count_rows(conn, table)
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_m1(ctx):
    """对账口径正确：三层一致的最小正常场景 0 block / 0 warn。"""
    # 只造「正常」夹具：快照 + 名单 + 计划全部对上
    _seed_snapshot(ctx, "20260930-150000")
    _seed_signal_run(ctx, "sg-ok-0001", snap_id="20260930-150000",
                     version_tag="dv-20260930-150000",
                     codes=["600001", "600002"])
    _seed_portfolio_plan(ctx, "pf-ok-0001", signal_run_id="sg-ok-0001",
                         buy_codes=["600001"])
    res = _run_recon(ctx)
    blocks = [d for d in res.diffs if d.severity == mc.SEV_BLOCK]
    warns = [d for d in res.diffs if d.severity == mc.SEV_WARN]
    # 判据看完后清空业务表，重建全套差异夹具供 M2..M6 使用
    conn = ctx.connect()
    try:
        for t in RESET_TABLES:
            conn.execute("DELETE FROM %s" % t)
        conn.commit()
    finally:
        conn.close()
    _build_full_fixture(ctx)
    return (not blocks and not warns), [
        "正常名单 pf-ok-0001 ↔ sg-ok-0001 ↔ 快照 20260930-150000：无 block、无 warn",
        "block %d 条、warn %d 条" % (len(blocks), len(warns)),
        "（判据完成后已重建全套差异夹具供后续判据使用）",
    ]


def check_m2(ctx):
    """孤儿信号检出：missing_snapshot（block）。"""
    res = _run_recon(ctx)
    hits = [d for d in res.diffs
            if d.diff_type == "missing_snapshot" and d.severity == mc.SEV_BLOCK
            and d.ref_id == "sg-orphansnap-0001"]
    return bool(hits), [
        "sg-orphansnap-0001 声称使用 snap-no-such-0001（不存在）",
        "命中 %d 条，均为 block" % len(hits),
    ]


def check_m3(ctx):
    """孤儿成交检出：orphan_order（block）。"""
    res = _run_recon(ctx)
    hits = [d for d in res.diffs
            if d.diff_type == "orphan_order" and d.severity == mc.SEV_BLOCK
            and d.ref_id == "pf-orphan-0001"]
    return bool(hits), [
        "pf-orphan-0001 指向 sg-no-such-0001（不存在）",
        "命中 %d 条，均为 block" % len(hits),
    ]


def check_m4(ctx):
    """名单外成交检出：code_not_in_signal（warn）。"""
    res = _run_recon(ctx)
    hits = [d for d in res.diffs
            if d.diff_type == "code_not_in_signal" and d.severity == mc.SEV_WARN
            and d.ref_id == "pf-notinsig-0001"]
    return bool(hits), [
        "pf-notinsig-0001 买入 999999 不在 sg-ok-0001 名单里",
        "命中 %d 条，均为 warn" % len(hits),
    ]


def check_m5(ctx):
    """降级数据检出：数据层已接入、当天却没快照 → degraded_data（warn）。"""
    with _data_layer(True):        # 「已接入」才该报 warn；未接入的 info 分支见 M11
        res = _run_recon(ctx)
    hits = [d for d in res.diffs
            if d.diff_type == "degraded_data" and d.severity == mc.SEV_WARN
            and d.ref_id == "sg-degraded-0001"]
    return bool(hits), [
        "sg-degraded-0001 的数据版本是 dv-none:seed（降级标记）",
        "数据层按「已接入」判定 → 命中 %d 条，均为 warn" % len(hits),
    ]


def check_m6(ctx):
    """演练计划识别：exercise_plan（info），且不误报为 block。"""
    res = _run_recon(ctx)
    hits = [d for d in res.diffs
            if d.diff_type == "exercise_plan" and d.severity == mc.SEV_INFO
            and d.ref_id == "pf-cut-0001"]
    blocks_for_cut = [d for d in res.diffs
                      if d.severity == mc.SEV_BLOCK and d.ref_id == "pf-cut-0001"]
    return (bool(hits) and not blocks_for_cut), [
        "pf-cut-0001 是回撤减仓演练（signal_id=cut:...），应记为 info 而非 block",
        "exercise_plan 命中 %d 条；该计划无 block" % len(hits),
    ]


def check_m7(ctx):
    """心跳正确性：数据层已接入时交易日三层 ok；非交易日整体 skip。"""
    with _data_layer(True):
        res = _run_recon(ctx)
    by_layer = {h.layer: h for h in res.heartbeats}
    ok_day = (len(by_layer) == 3
              and all(h.status == "ok" for h in by_layer.values()))
    # 非交易日：用 2026-10-03（周六，主库日历为休市）
    with _data_layer(True):
        res2 = _run_recon(ctx, "2026-10-03")
    skipped = all(h.status == "skip" for h in res2.heartbeats)
    return ok_day and skipped and len(res2.heartbeats) >= 1, [
        "交易日 %s 三层心跳（数据层按已接入）：%s" % (TRADE_DAY, "、".join(
            "%s=%s" % (k, v.status) for k, v in sorted(by_layer.items()))),
        "非交易日 2026-10-03 心跳：全部 skip（%d 层）" % len(res2.heartbeats),
    ]


def check_m11(ctx):
    """数据层未接入不喊狼、接入后真缺失必须红（同一夹具两种设定，结论必须相反）。

    夹具默认在 TRADE_DAY 造了快照，所以先把它摘掉，才能测「交易日却没有快照」这条路径。
    分两段验：
      · degraded_data 分级：未接入 → info（看得见但不算告警）；已接入 → warn；
      · data 心跳：未接入 → skip 且 heartbeat_ok 真；已接入 → missing 且 heartbeat_ok 假。
    只测前一半就是「永远绿的检查」：真接入那天真缺快照，也可能还是绿的。
    """
    conn = ctx.connect()
    saved = []
    try:
        cols = [r[1] for r in conn.execute("PRAGMA table_info(data_snapshot)")]
        rows = conn.execute("SELECT * FROM data_snapshot WHERE trade_date = ?",
                            (TRADE_DAY,)).fetchall()
        saved = [tuple(r) for r in rows]
        conn.execute("DELETE FROM data_snapshot WHERE trade_date = ?", (TRADE_DAY,))
        conn.commit()
    finally:
        conn.close()

    try:
        with _data_layer(False):
            off = _run_recon(ctx)
        with _data_layer(True):
            on = _run_recon(ctx)
    finally:
        if saved:
            conn = ctx.connect()
            try:
                conn.executemany(
                    "INSERT OR REPLACE INTO data_snapshot (%s) VALUES (%s)"
                    % (", ".join(cols), ", ".join("?" * len(cols))), saved)
                conn.commit()
            finally:
                conn.close()

    def pick(res, sev):
        return [d for d in res.diffs
                if d.diff_type == "degraded_data" and d.severity == sev
                and d.ref_id == "sg-degraded-0001"]

    off_hb = {h.layer: h for h in off.heartbeats}.get("data")
    on_hb = {h.layer: h for h in on.heartbeats}.get("data")

    problems = []
    if len(pick(off, mc.SEV_INFO)) != 1 or pick(off, mc.SEV_WARN):
        problems.append("未接入时应恰好 1 条 info、0 条 warn，实得 %d/%d"
                        % (len(pick(off, mc.SEV_INFO)), len(pick(off, mc.SEV_WARN))))
    # 【2026-10-31】原来这里写死校验「仍是骨架」四个字 —— 那就是在判据里埋一句
    # 会过期的话：文案一改（哪怕是如实更新），这条立刻假红。改成校验「detail 引用了
    # DATA_LAYER_TODO 这个常量本身」，文案怎么改都不影响判据。
    if not pick(off, mc.SEV_INFO) or mc.DATA_LAYER_TODO[:8] not in pick(off, mc.SEV_INFO)[0].detail:
        problems.append("未接入时 detail 没写清原因（应引用 DATA_LAYER_TODO 常量，当前实测不 match）")
    if off_hb is None or off_hb.status != "skip":
        problems.append("未接入时 data 心跳应为 skip，实得 %s"
                        % (off_hb.status if off_hb else "无"))
    if not off.heartbeat_ok():
        problems.append("未接入时 heartbeat_ok 应为真（skip 不算缺）")
    if len(pick(on, mc.SEV_WARN)) != 1:
        problems.append("已接入时应恰好 1 条 warn，实得 %d" % len(pick(on, mc.SEV_WARN)))
    if on_hb is None or on_hb.status != "missing":
        problems.append("已接入时 data 心跳应为 missing，实得 %s"
                        % (on_hb.status if on_hb else "无"))
    if on.heartbeat_ok():
        problems.append("已接入时 heartbeat_ok 应为假（真缺失必须红）")
    # 落库值必须与方法同口径：这是「同一事实两处维护」的坑（0.2.0 曾栽在这里——
    # 方法改成只认 missing，落库还是 all(status=="ok")，看板天天红）。★
    conn = ctx.connect()
    try:
        for tag, res in (("未接入", off), ("已接入", on)):
            row = conn.execute("SELECT heartbeat_ok FROM reconciliation WHERE rec_id=?",
                               (res.rec_id,)).fetchone()
            got = bool(row[0]) if row else None
            want = res.heartbeat_ok()
            if got != want:
                problems.append("%s 落库 heartbeat_ok=%s ≠ 方法 %s（两处口径漂移）"
                                % (tag, got, want))
    finally:
        conn.close()

    ok = not problems
    details = [
        "摘掉 %s 的快照（%d 行）制造「交易日无快照」" % (TRADE_DAY, len(saved)),
        "未接入：degraded info %d / warn %d · data 心跳 %s · heartbeat_ok=%s"
        % (len(pick(off, mc.SEV_INFO)), len(pick(off, mc.SEV_WARN)),
           off_hb.status if off_hb else "无", off.heartbeat_ok()),
        "已接入：degraded warn %d · data 心跳 %s · heartbeat_ok=%s"
        % (len(pick(on, mc.SEV_WARN)), on_hb.status if on_hb else "无", on.heartbeat_ok()),
        "快照已还原 %d 行" % len(saved),
    ]
    if problems:
        details.extend(["未通过：" + p for p in problems])
    return ok, details


def check_m8(ctx):
    """幂等：同输入连跑两次 → 第二次复用记录、库行数不变。"""
    before = _count(ctx, "reconciliation")
    r1 = _run_recon(ctx)
    r2 = _run_recon(ctx)
    after = _count(ctx, "reconciliation")
    same_fp = r1.fingerprint == r2.fingerprint
    return (r2.reused and same_fp and after == before), [
        "第一次 rec_id=%s；第二次 %s（reused=%s）"
        % (r1.rec_id, r2.rec_id, r2.reused),
        "指纹一致=%s；reconciliation 行数 %d → %d"
        % (same_fp, before, after),
    ]


def check_m9(ctx):
    """命令行冒烟：qs.py monitor --action run / list 退出码 0。"""
    details = []
    ok = True
    for args in (["monitor", "--action", "list", "--db", ctx.db_path],
                 ["monitor", "--action", "run", "--db", ctx.db_path],
                 ["monitor", "--action", "show", "--db", ctx.db_path],
                 ["monitor", "--action", "heartbeat", "--date", TRADE_DAY,
                  "--db", ctx.db_path]):
        proc = subprocess.run(
            [sys.executable, QS_PY, *args],
            cwd=str(PROJECT_ROOT), capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=120)
        details.append("qs.py %s → 退出码 %d" % (" ".join(args), proc.returncode))
        if proc.returncode != 0:
            ok = False
            details.append(proc.stdout[-400:])
            details.append(proc.stderr[-400:])
    return ok, details


def check_m10(ctx):
    """落库可读回：三表有数据，show 能读回同一 rec_id。"""
    conn = ctx.connect()
    try:
        rec = store.latest_rec(conn, TRADE_DAY)
        if rec is None:
            return False, ["没有对账记录"]
        rec_id = str(rec["rec_id"])
        n_diff = store.count_rows(conn, "reconciliation_diff")
        n_hb = store.count_rows(conn, "monitor_heartbeat")
        result = mc.load_result(conn, rec_id)
        return (n_diff > 0 and n_hb > 0 and result.rec_id == rec_id), [
            "reconciliation_diff %d 行、monitor_heartbeat %d 行"
            % (n_diff, n_hb),
            "load_result 读回 rec_id=%s 一致" % result.rec_id,
        ]
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="verify_monitor.py", description="监控与对账层自检")
    p.add_argument("--run-dir", default=os.path.join(_HERE, "_verify_work"))
    p.add_argument("--report", default=os.path.join(_HERE, "verify_report.txt"))
    args = p.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)
    ctx = Context(run_dir)

    checker = Checker()
    print("量化系统 · 监控与对账层自检 monitor-0.1.0")
    print("自检库：%s" % ctx.db_path)
    for note in ctx.notes:
        print("说明：%s" % note)

    checker.run("M1", "对账口径正确：三层一致的正常场景无 block/warn", lambda: check_m1(ctx))
    checker.run("M2", "孤儿信号检出：missing_snapshot（block）", lambda: check_m2(ctx))
    checker.run("M3", "孤儿成交检出：orphan_order（block）", lambda: check_m3(ctx))
    checker.run("M4", "名单外成交检出：code_not_in_signal（warn）", lambda: check_m4(ctx))
    checker.run("M5", "降级数据检出：degraded_data（warn）", lambda: check_m5(ctx))
    checker.run("M6", "演练计划识别：exercise_plan（info），不误报 block", lambda: check_m6(ctx))
    checker.run("M7", "心跳正确性：交易日三层齐全，非交易日 skip", lambda: check_m7(ctx))
    checker.run("M8", "幂等：同输入连跑两次复用记录、行数不变", lambda: check_m8(ctx))
    checker.run("M9", "命令行冒烟：qs.py monitor run/list/show 退出码 0", lambda: check_m9(ctx))
    checker.run("M10", "落库可读回：三表有数据，show 读回一致", lambda: check_m10(ctx))
    checker.run("M11",
                "★数据层未接入不喊狼、接入后真缺失必须红（双向验证）",
                lambda: check_m11(ctx))

    ok = checker.summary()

    lines = [
        "监控与对账层自检报告（%s）" % "PASS" if ok else "FAIL",
        "自检库：%s" % ctx.db_path,
        "主库副本：%s" % MAIN_DB,
        "判据：M1..M11（见 verify_monitor.py 头注释）",
        "PASS %d / FAIL %d" % (len(checker.passed), len(checker.failed)),
    ]
    report = os.path.abspath(args.report)
    with open(report, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    print("\n完整报告：%s" % report)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
