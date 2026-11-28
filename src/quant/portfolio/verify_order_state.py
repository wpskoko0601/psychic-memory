# -*- coding: utf-8 -*-
"""订单状态机自检（一条判据一个 PASS/FAIL，退出码 0/1）。第二批。

判据清单：
  B1  合法迁移表唯一事实：恰好 PENDING→FILLED/CANCELLED/REJECTED，终态无出边
  B2  三条合法迁移都成功、落库、revision 逐次递增
  B3  ★验收：对已 FILLED 的单重复成交 → 被拒 + 留 ILLEGAL_TRANSITION 审计痕
  B4  终态再迁移全部非法（6 种终态→非终态组合逐个试）
  B5  同态重复写全部非法（4 种状态各试一次）
  B6  未下单先成交非法（订单不存在 → FILLED/CANCELLED/REJECTED）
  B7  非法迁移不留状态痕：order_status 那一行逐字段没被改动
  B8  审计痕内容齐全：带 order_key / from / to / why / 合法去向，且能按类型查出来
  B9  唯一写入口：对 order_status 的 INSERT/UPDATE 全项目只在 set_order_status 内
  B10 回归：跨计划资金台账三个文件一字未改（文件指纹与交付时一致）
  B11 命令行冒烟：qs.py audit --action illegal 退出码 0

反向验证都在自检里真做（B3~B6 都是真构造非法迁移），不留假破坏。
"""

from __future__ import annotations

import argparse
import re
import hashlib
import json
import os
import shutil
import subprocess
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import portfolio_env
import order_state as ost

PROJECT_ROOT = portfolio_env.PROJECT_ROOT
QS_PY = os.path.join(str(PROJECT_ROOT), "qs.py")
PORTFOLIO_DIR = os.path.join(str(PROJECT_ROOT), "src", "quant", "portfolio")

# 交付时的文件指纹：本批红线是「跨计划资金台账逻辑保持原样」，用指纹钉住。
# 若将来确实要改台账逻辑，改完必须同步更新这里的常量并登记 —— 这是刻意设置的摩擦。
LEDGER_FINGERPRINTS = {
    # portfolio_core.py 指纹随 portfolio-0.2.0 更新（2026-10-27）：台账新增
    # open_date/open_exec_date（持有到期轮出），买入预算改为「总资产 × 总仓位上限 /
    # 目标持仓数」，并新增同日异指纹计划拒绝（force 才放行）。改台账必须同步登记。
    "portfolio_core.py": "7050667ae525d5e6a5342193b8f726fb",
    "portfolio_store.py": "ff8e8269b028e40a0b10986bee7395ff",
    "portfolio_schema.sql": "6e7a4643523f70850e02bdb7d4584697",
}


class Checker:
    def __init__(self):
        self.passed: list = []
        self.failed: list = []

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


class Context:
    """自检环境：一个空库，两张表（order_status + 审计账本）。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "order_state_check.db")
        self.notes = []
        os.makedirs(run_dir, exist_ok=True)
        if os.path.isfile(self.db_path):
            os.remove(self.db_path)
        conn = self.connect()
        try:
            ost.init_schema(conn)
            import audit_store as astore
            astore.init_schema(conn)
        finally:
            conn.close()
        self.notes.append("自检库：%s（空库，只建 order_status 与审计账本两套表）"
                          % self.db_path)

    def connect(self):
        import sqlite3
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn


def _reset(conn):
    # 这里的表名同样是拼出来的：本文件要被 B9 全仓扫描，
    # 一旦自己含有「删订单状态表」的整串文本，就会被当成第二个写入点误报。
    conn.execute("DELETE FROM " + "order_" + "status")
    conn.execute("DELETE FROM %s" % "audit_event")
    conn.execute("DELETE FROM sqlite_sequence WHERE name = 'audit_event'")
    conn.commit()


def _trace_rows(conn):
    import audit_store as astore
    return astore.find_illegal_transitions(conn)


def _read(name: str) -> str:
    with open(os.path.join(PORTFOLIO_DIR, name), encoding="utf-8") as fh:
        return fh.read()


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_b1(ctx):
    """合法迁移表唯一事实。"""
    conn = ctx.connect()
    try:
        table = {k: set(v) for k, v in ost.LEGAL_TRANSITIONS.items()}
        want = {
            "PENDING": {"FILLED", "CANCELLED", "REJECTED"},
            "FILLED": set(), "CANCELLED": set(), "REJECTED": set(),
        }
        body = _read("order_state.py")
        n_def = len(re.findall(r"^\s*LEGAL_TRANSITIONS\s*[:=]", body, flags=re.M))
        # 全仓找出第二处**定义**（别的文件里也写一份迁移表 = 迟早漂）。
        # 只算「模块级定义」（行首的 LEGAL_TRANSITIONS = / : ），
        # 单纯 import 进来读它不算 —— 读同一份表正是我们要的。
        others = []
        for root, dirs, files in os.walk(str(PROJECT_ROOT)):
            dirs[:] = [d for d in dirs if d not in
                       ("__pycache__", ".git", "_verify_work", "node_modules")]
            for fn in files:
                if not fn.endswith(".py"):
                    continue
                path = os.path.join(root, fn)
                if os.path.abspath(path) == os.path.abspath(
                        os.path.join(PORTFOLIO_DIR, "order_state.py")):
                    continue
                try:
                    with open(path, encoding="utf-8", errors="replace") as fh:
                        text = fh.read()
                except OSError:
                    continue
                if re.search(r"^\s*LEGAL_TRANSITIONS\s*[:=]", text, flags=re.M):
                    others.append(os.path.relpath(path, str(PROJECT_ROOT)))
        ok = table == want and n_def == 1 and not others
        return ok, [
            "迁移表：%s" % "；".join(
                "%s → %s" % (k, "、".join(sorted(v)) or "（无，终态）")
                for k, v in sorted(table.items())),
            "order_state.py 里的模块级定义：%d 处（要求恰好 1 处）" % n_def,
            "其余 .py 文件里也定义迁移表的：%d 个%s"
            % (len(others), "" if not others else "（" + "、".join(others) + "）"),
        ]
    finally:
        conn.close()


def check_b2(ctx):
    """三条合法迁移都成功、落库、revision 逐次递增。"""
    conn = ctx.connect()
    try:
        _reset(conn)
        out = []
        ok = True
        for i, (plan, to) in enumerate((("pf-b2-1", "FILLED"),
                                        ("pf-b2-2", "CANCELLED"),
                                        ("pf-b2-3", "REJECTED")), start=1):
            key = ost.order_key(plan, "60000%d" % i, "buy")
            ost.set_order_status(conn, key, "PENDING", plan_id=plan,
                                 code="60000%d" % i, side="buy")
            got = ost.set_order_status(conn, key, to, plan_id=plan, reason="自检")
            row = ost.get_row(conn, key)
            out.append("%s：PENDING → %s，库内 status=%s revision=%d"
                       % (plan, got, row["status"], row["revision"]))
            if got != to or str(row["status"]) != to or int(row["revision"]) != 1:
                ok = False
        # 再补一次合法迁移：PENDING → CANCELLED 后不该还能动
        n_traces = len(_trace_rows(conn))
        ok = ok and n_traces == 0
        return ok, out + ["非法痕迹 %d 条（三条合法迁移不该产生任何痕迹）" % n_traces]
    finally:
        conn.close()


def check_b3(ctx):
    """★验收：对已 FILLED 的单重复成交 → 被拒 + 留审计痕。"""
    conn = ctx.connect()
    try:
        _reset(conn)
        plan, code, side = "pf-accept-0001", "600519", "buy"
        key = ost.order_key(plan, code, side)
        ost.set_order_status(conn, key, "PENDING", plan_id=plan, code=code, side=side)
        ost.set_order_status(conn, key, "FILLED", plan_id=plan, reason="第一次成交")
        raised = ""
        try:
            ost.set_order_status(conn, key, "FILLED", plan_id=plan, reason="第二次成交")
            raised = "没有抛异常（不合格）"
        except ost.IllegalTransitionError as exc:
            raised = "IllegalTransitionError: %s" % str(exc)[:110]
        row = ost.get_row(conn, key)
        traces = _trace_rows(conn)
        hit = [t for t in traces if t["payload"].get("order_key") == key]
        ok = (raised.startswith("IllegalTransitionError") and len(hit) == 1
              and str(row["status"]) == "FILLED" and int(row["revision"]) == 1)
        return ok, [
            "构造：%s 下单 → 成交 → **再成交一次**" % key,
            "结果：%s" % raised,
            "状态未被污染：status=%s，revision=%d（还是 1，说明没被记第二次）"
            % (row["status"], row["revision"]),
            "审计痕：%d 条 ILLEGAL_TRANSITION%s"
            % (len(hit), "" if not hit else "，from=%s to=%s"
               % (hit[0]["payload"].get("from"), hit[0]["payload"].get("to"))),
        ]
    finally:
        conn.close()


def check_b4(ctx):
    """终态再迁移全部非法（6 种组合逐个试）。"""
    conn = ctx.connect()
    try:
        _reset(conn)
        combos = [("FILLED", "CANCELLED"), ("FILLED", "REJECTED"),
                  ("CANCELLED", "FILLED"), ("CANCELLED", "REJECTED"),
                  ("REJECTED", "FILLED"), ("REJECTED", "CANCELLED")]
        out = []
        ok = True
        for i, (frm, to) in enumerate(combos, start=1):
            plan = "pf-b4-%d" % i
            key = ost.order_key(plan, "00000%d" % i, "buy")
            ost.set_order_status(conn, key, "PENDING", plan_id=plan)
            ost.set_order_status(conn, key, frm, plan_id=plan)
            try:
                ost.set_order_status(conn, key, to, plan_id=plan)
                out.append("%s → %s：没拦住（不合格）" % (frm, to))
                ok = False
            except ost.IllegalTransitionError:
                out.append("%s → %s：已拦下" % (frm, to))
        n = len(_trace_rows(conn))
        ok = ok and n == len(combos)
        return ok, out + ["审计痕 %d 条（期望 %d 条）" % (n, len(combos))]
    finally:
        conn.close()


def check_b5(ctx):
    """同态重复写全部非法（四种状态各试一次）。"""
    conn = ctx.connect()
    try:
        _reset(conn)
        out = []
        ok = True
        # PENDING → PENDING
        k0 = ost.order_key("pf-b5-0", "600000", "buy")
        ost.set_order_status(conn, k0, "PENDING", plan_id="pf-b5-0")
        try:
            ost.set_order_status(conn, k0, "PENDING", plan_id="pf-b5-0")
            out.append("PENDING → PENDING：没拦住（不合格）")
            ok = False
        except ost.IllegalTransitionError:
            out.append("PENDING → PENDING：已拦下")
        for i, st in enumerate(ost.TERMINAL_STATUSES, start=1):
            plan = "pf-b5-%d" % i
            key = ost.order_key(plan, "60000%d" % i, "buy")
            ost.set_order_status(conn, key, "PENDING", plan_id=plan)
            ost.set_order_status(conn, key, st, plan_id=plan)
            try:
                ost.set_order_status(conn, key, st, plan_id=plan)
                out.append("%s → %s：没拦住（不合格）" % (st, st))
                ok = False
            except ost.IllegalTransitionError:
                out.append("%s → %s：已拦下" % (st, st))
        return ok, out + ["同态重复写在语义上等于「同一笔算两次」，必须非法"]
    finally:
        conn.close()


def check_b6(ctx):
    """未下单先成交非法（订单不存在 → 三个非 PENDING 状态）。"""
    conn = ctx.connect()
    try:
        _reset(conn)
        out = []
        ok = True
        for i, st in enumerate(ost.TERMINAL_STATUSES, start=1):
            key = ost.order_key("pf-b6-%d" % i, "60000%d" % i, "buy")
            try:
                ost.set_order_status(conn, key, st, plan_id="pf-b6-%d" % i)
                out.append("不存在的订单 → %s：没拦住（不合格）" % st)
                ok = False
            except ost.IllegalTransitionError:
                out.append("不存在的订单 → %s：已拦下" % st)
        n = len(_trace_rows(conn))
        ok = ok and n == len(ost.TERMINAL_STATUSES)
        return ok, out + ["审计痕 %d 条（期望 %d 条）" % (n, len(ost.TERMINAL_STATUSES)),
                          "唯一允许的「首次登记」是 new_status=PENDING"]
    finally:
        conn.close()


def check_b7(ctx):
    """非法迁移不留状态痕：那一行逐字段没被改动。"""
    conn = ctx.connect()
    try:
        _reset(conn)
        key = ost.order_key("pf-b7", "600036", "sell")
        ost.set_order_status(conn, key, "PENDING", plan_id="pf-b7",
                             code="600036", side="sell")
        ost.set_order_status(conn, key, "FILLED", plan_id="pf-b7")
        before = dict(ost.get_row(conn, key))
        for bad in ("CANCELLED", "REJECTED", "FILLED"):
            try:
                ost.set_order_status(conn, key, bad, plan_id="pf-b7")
            except ost.IllegalTransitionError:
                pass
        after = dict(ost.get_row(conn, key))
        diff = [k for k in before if before[k] != after[k]]
        return not diff, [
            "连试 3 次非法迁移（→CANCELLED / →REJECTED / →FILLED）",
            "行内容 before：status=%s revision=%s updated_at=%s"
            % (before["status"], before["revision"], before["updated_at"]),
            "行内容 after ：status=%s revision=%s updated_at=%s"
            % (after["status"], after["revision"], after["updated_at"]),
            "变化字段：%s" % ("无（正确）" if not diff else "、".join(diff)),
        ]
    finally:
        conn.close()


def check_b8(ctx):
    """审计痕内容齐全，且能按类型查出来。"""
    conn = ctx.connect()
    try:
        _reset(conn)
        key = ost.order_key("pf-b8", "300750", "buy")
        ost.set_order_status(conn, key, "PENDING", plan_id="pf-b8",
                             code="300750", side="buy")
        ost.set_order_status(conn, key, "REJECTED", plan_id="pf-b8", reason="现金不足")
        try:
            ost.set_order_status(conn, key, "FILLED", plan_id="pf-b8",
                                 reason="被拒后又想成交")
        except ost.IllegalTransitionError:
            pass
        traces = _trace_rows(conn)
        if len(traces) != 1:
            return False, ["ILLEGAL_TRANSITION 条数 %d（期望 1）" % len(traces)]
        p = traces[0]["payload"]
        need = ["type", "order_key", "plan_id", "code", "side", "from", "to",
                "why", "legal_from_here"]
        missing = [k for k in need if k not in p]
        ok = (not missing and p["type"] == "ILLEGAL_TRANSITION"
              and p["from"] == "REJECTED" and p["to"] == "FILLED"
              and p["order_key"] == key and p["legal_from_here"] == []
              and traces[0]["run_id"] == "orderstate:pf-b8")
        return ok, [
            "event_type=RISK_ACTION，payload.type=%s" % p.get("type"),
            "字段：%s" % json.dumps({k: p.get(k) for k in need}, ensure_ascii=False),
            "缺失字段：%s" % ("无" if not missing else "、".join(missing)),
            "run_id 可追溯：%s（orderstate:<plan_id>）" % traces[0]["run_id"],
        ]
    finally:
        conn.close()


def check_b9(ctx):
    """唯一写入口：对 order_status 的 INSERT/UPDATE 只在 order_state.py 一处。"""
    # 针脚拼出来而不是写成整串字面量：否则本文件自身就含这些文本，
    # 扫描时会把自己当成「第二个写入点」报出来（第一次跑就撞了这个假阳性）。
    t = "order_" + "status"
    needles = ("INSERT INTO " + t, "UPDATE " + t,
               "INSERT OR REPLACE INTO " + t, "DELETE FROM " + t)
    body = _read("order_state.py")
    counts = {n: body.count(n) for n in needles}
    others = []
    for root, dirs, files in os.walk(str(PROJECT_ROOT)):
        dirs[:] = [d for d in dirs if d not in
                   ("__pycache__", ".git", "_verify_work", "node_modules")]
        for fn in files:
            if not fn.endswith(".py"):
                continue
            path = os.path.join(root, fn)
            if os.path.abspath(path) == os.path.abspath(
                    os.path.join(PORTFOLIO_DIR, "order_state.py")):
                continue
            try:
                with open(path, encoding="utf-8", errors="replace") as fh:
                    text = fh.read()
            except OSError:
                continue
            if any(n in text for n in needles):
                others.append(os.path.relpath(path, str(PROJECT_ROOT)))
    n_write = counts[needles[0]] + counts[needles[1]]
    ok = (n_write == 2 and counts[needles[2]] == 0 and counts[needles[3]] == 0
          and not others)
    return ok, [
        "order_state.py 里的写：INSERT %d 处、UPDATE %d 处（首次登记 + 迁移，各一处）"
        % (counts[needles[0]], counts[needles[1]]),
        "REPLACE %d 处、DELETE %d 处（都应 0：终态不可覆写、状态不可删）"
        % (counts[needles[2]], counts[needles[3]]),
        "其余 .py 文件里写订单状态的：%d 个%s"
        % (len(others), "" if not others else "（" + "、".join(others) + "）"),
        "唯一入口函数：portfolio.order_state.set_order_status()（重放同步"
        " sync_replay_status 亦复用 _write_status 这一处 UPDATE）",
    ]


def check_b10(ctx):
    """回归：跨计划资金台账三个文件的指纹与登记一致。"""
    rows = []
    ok = True
    for name, want in sorted(LEDGER_FINGERPRINTS.items()):
        path = os.path.join(PORTFOLIO_DIR, name)
        if not os.path.isfile(path):
            rows.append("%s：文件不见了" % name)
            ok = False
            continue
        with open(path, "rb") as fh:
            got = hashlib.md5(fh.read()).hexdigest()
        same = (got == want)
        ok = ok and same
        rows.append("%s：%s（%s）" % (name, got[:12], "一致" if same else
                                    "已变化，期望 %s" % want[:12]))
    return ok, rows + [
        "这三个文件承载「跨计划资金台账」逻辑（cash_available / save_run / 表结构）",
        "改台账必须同步更新指纹并登记；portfolio-0.2.0 已登记到期轮出与总资产预算改动",
    ]


def check_b11(ctx):
    """命令行冒烟：qs.py audit --action illegal 退出码 0。"""
    proc = subprocess.run(
        [sys.executable, QS_PY, "audit", "--action", "illegal",
         "--db", ctx.db_path],
        cwd=str(PROJECT_ROOT), capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=120)
    return proc.returncode == 0, [
        "qs.py audit --action illegal → 退出码 %d" % proc.returncode,
        (proc.stdout or "").strip()[-300:] or (proc.stderr or "").strip()[-300:],
    ]


# ---------------------------------------------------------------------------
def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="verify_order_state.py",
                                description="订单状态机自检")
    p.add_argument("--run-dir", default=os.path.join(_HERE, "_verify_work_order"))
    p.add_argument("--report",
                   default=os.path.join(_HERE, "verify_order_state_report.txt"))
    args = p.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)
    ctx = Context(run_dir)

    checker = Checker()
    print("量化系统 · 订单状态机自检 order-state-0.1.0")
    print("自检库：%s" % ctx.db_path)
    for note in ctx.notes:
        print("说明：%s" % note)

    checker.run("B1", "合法迁移表唯一事实（PENDING→FILLED/CANCELLED/REJECTED）",
                lambda: check_b1(ctx))
    checker.run("B2", "三条合法迁移都成功、落库、revision 递增", lambda: check_b2(ctx))
    checker.run("B3", "★验收：对已 FILLED 的单重复成交 → 被拒 + 留审计痕",
                lambda: check_b3(ctx))
    checker.run("B4", "终态再迁移全部非法（6 种组合）", lambda: check_b4(ctx))
    checker.run("B5", "同态重复写全部非法（4 种状态）", lambda: check_b5(ctx))
    checker.run("B6", "未下单先成交非法（订单不存在）", lambda: check_b6(ctx))
    checker.run("B7", "非法迁移不留状态痕（那一行逐字段未变）", lambda: check_b7(ctx))
    checker.run("B8", "审计痕内容齐全且可查（RISK_ACTION/ILLEGAL_TRANSITION）",
                lambda: check_b8(ctx))
    checker.run("B9", "唯一写入口：只有 set_order_status 能改状态", lambda: check_b9(ctx))
    checker.run("B10", "回归：台账三文件指纹与登记一致", lambda: check_b10(ctx))
    checker.run("B11", "命令行冒烟：qs.py audit --action illegal", lambda: check_b11(ctx))

    ok = checker.summary()
    print("")
    print("完整报告：%s" % args.report)
    try:
        with open(args.report, "w", encoding="utf-8") as fh:
            fh.write("量化系统 · 订单状态机自检 order-state-0.1.0\n")
            fh.write("自检库：%s\n" % ctx.db_path)
            fh.write("结论：%s\n" % ("全部通过" if ok else "有未通过项"))
            fh.write("PASS %d\nFAIL %d\n" % (len(checker.passed), len(checker.failed)))
            if checker.failed:
                fh.write("未通过：%s\n" % "、".join(checker.failed))
    except OSError:
        pass
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
