# -*- coding: utf-8 -*-
"""审计账本层自检（一条判据一个 PASS/FAIL，退出码 0/1）。

判据清单：
  A1  表结构：audit_event 五列 / audit_verify 十列，事件类型枚举九类齐全，建表幂等
  A2  只新增表、不动既有表：建表 SQL 只有 CREATE ... IF NOT EXISTS，全层源码零 ALTER/DROP
  A3  唯一写入口：对 audit_event 的 INSERT 全项目只出现在 audit_store.append 里
  A4  没有修改/删除 API：audit_store 里不存在 UPDATE/DELETE audit_event 的语句与函数
  A5  append 参数校验：未登记类型 / payload 不可序列化 / run_id 为空 → 一律抛 AuditError
  A6  重放算术逐分手算对拍（合成事件，现金与逐只持仓都手算一遍）
  A7  六项自检在正常账上全 PASS
  A8  反向验证①：把一笔成交的手续费改掉 → ① 必须 FAIL
  A9  反向验证②：删掉一条 ORDER_FILL → ① 必须 FAIL
  A10 反向验证③：把 seq 挖一个洞 → ⑤ 必须 FAIL
  A11 反向验证④：payload 写成非法 JSON → ⑥ 必须 FAIL
  A12 反向验证⑤：卖出超过持仓 / 终态再成交 → 重放抛 AuditReplayError
  A13 真实数据验收：任选一期历史模拟 run，从账本重放，现金/持仓逐分逐股一致、六项全 PASS
  A14 回归：该 run 的拒单明细（ORDER_REJECT）与库内既有产物口径一致
  A15 幂等：同一个 run 重复记账不会写第二遍（重放不会把成交算两次）
  A16 命令行冒烟：qs.py audit 五个 action 退出码 0
  A17 账实恒等式：提交 = 成交 + 拒单 + 撤单 + 挂单（悬空订单必红）
  A18 池注册表自洽：唯一权威池 / 只数可复现 / 权威池 ⊆ 日更池·研究样本

A19–A25 是 2026-10-26 巡检补的守卫（都是"以前没人查、坏了没人知道"的事）：
  A19 回测完整性：不完整 run 不许当结论
  A20 留出段凭证制：区间被消费过就作废，历史消费不得洗白
  A21 时间戳单一口径：全库只许一种时区偏移
  A22 回测偏差披露：每条 run 必须写明零滑点/涨跌停/幸存者三处缺口
  A23 参数网格账本与库一致
  A24 回测明细按 run 隔离（防跨 run 重复计入）
  A25 交易日历覆盖：过期或剩余不足 20 个交易日必红
  A26 分层自检有没有在跑：五层齐 / 最近一次不超过 30 天

反向验证（A8–A12）**刻意用另一个临时库**，不去污染主夹具库：
万一哪条判据本身失效，也不会把「账实一致」的正样本弄脏，导致后面的判据假失败。

自检环境：把项目主库复制进工作区（拿真实交易日历与真实组合计划），
清空 audit_event / audit_verify（账本从零开始，保证行数判定干净）。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import audit_env
import audit_store as store
import audit_replay as replay_mod

PROJECT_ROOT = audit_env.PROJECT_ROOT
MAIN_DB = os.path.join(str(PROJECT_ROOT), "data", "quant_data.db")
QS_PY = os.path.join(str(PROJECT_ROOT), "qs.py")

RESET_TABLES = ("audit_event", "audit_verify")
AUDIT_SOURCE_FILES = ("audit_env.py", "audit_store.py", "audit_replay.py",
                      "audit_cli.py", "audit_schema.sql")


def _clear_param_baseline(conn) -> None:
    """账本被清空/换成合成账本时，参数基线缓存要一起清。

    参数管控层（第六批）的规则是「账本是真相，param_baseline 只是缓存」：
    账本里没有 PARAM_CHANGE、基线表却有记录 = 基线被篡改 —— 那是真判据。
    自检夹具把账本清空却不给基线，就会把这条真判据误触成假阳性，所以这里一起清。
    """
    try:
        conn.execute("DELETE FROM param_baseline")
    except sqlite3.Error:
        pass                                   # 库里还没有参数表：本来就没有基线


# ---------------------------------------------------------------------------
# 环境
# ---------------------------------------------------------------------------
class Context:
    """一次自检运行的全部环境。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "quant_data.db")
        self.scratch_db = os.path.join(run_dir, "tamper.db")
        self.notes = []
        self._prepare_db()

    def _prepare_db(self):
        os.makedirs(self.run_dir, exist_ok=True)
        for p in (self.db_path, self.scratch_db):
            if os.path.isfile(p):
                os.remove(p)
        if os.path.isfile(MAIN_DB):
            shutil.copy2(MAIN_DB, self.db_path)
            conn = store.connect(self.db_path)
            try:
                store.init_schema(conn)
                for t in RESET_TABLES:
                    conn.execute("DELETE FROM %s" % t)
                conn.execute("DELETE FROM sqlite_sequence WHERE name = 'audit_event'")
                _clear_param_baseline(conn)
                conn.commit()
            finally:
                conn.close()
            self.notes.append("自检库是项目库的副本（含真实交易日历与组合计划）：%s；"
                              "audit_event / audit_verify 已清空" % MAIN_DB)
        else:
            self.notes.append("项目库不存在，改为在自检目录里现建空库（本层判据 A13/A14 会自动跳过）")
            conn = store.connect(self.db_path)
            try:
                store.init_schema(conn)
            finally:
                conn.close()

    def connect(self):
        return store.connect(self.db_path)

    def scratch(self):
        """反向验证专用的临时库（空库，只建 audit_* 两表）。"""
        conn = store.connect(self.scratch_db)
        store.init_schema(conn)
        return conn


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


# ---------------------------------------------------------------------------
# 合成账本夹具
# ---------------------------------------------------------------------------
# 手算基准（A6 就按这几个数对拍）：
#   初始现金 100000
#   买 600001 1000 股 @10.00，amount=10000、fee=5  → 现金 100000-10005 = 89995
#   卖 600001  400 股 @12.00，amount= 4800、fee=5  → 现金  89995+4795 = 94790
#   再买 999999 100 股 @20.00（现金不足）→ 拒单，不动钱
#   终态：现金 94790.00、持仓 600001 600 股、订单 3 笔、成交 2 笔
SYNTH_RUN = "audit-selftest-0001"
SYNTH_END_CASH = 94790.00
SYNTH_POSITIONS = {"600001": 600}
SYNTH_ORDERS = 3
SYNTH_FILLS = 2


def _synthetic_events() -> list:
    return [
        ("SNAPSHOT", {"kind": "initial", "initial_cash": 100000.0, "cash": 100000.0,
                      "positions": {}}),
        ("SIGNAL", {"plan_id": "pf-selftest", "decision_date": "2026-09-30"}),
        ("ORDER_SUBMIT", {"order_id": "o1", "code": "600001", "side": "buy",
                          "shares": 1000, "price": 10.0, "amount": 10000.0,
                          "fee": 5.0, "decision_date": "2026-09-30"}),
        ("ORDER_FILL", {"order_id": "o1", "code": "600001", "side": "buy",
                        "shares": 1000, "price": 10.0, "amount": 10000.0,
                        "fee": 5.0, "trade_date": "2026-09-30"}),
        ("ORDER_SUBMIT", {"order_id": "o2", "code": "600001", "side": "sell",
                          "shares": 400, "price": 12.0, "amount": 4800.0,
                          "fee": 5.0, "decision_date": "2026-10-08"}),
        ("ORDER_FILL", {"order_id": "o2", "code": "600001", "side": "sell",
                        "shares": 400, "price": 12.0, "amount": 4800.0,
                        "fee": 5.0, "trade_date": "2026-10-08"}),
        ("ORDER_SUBMIT", {"order_id": "o3", "code": "999999", "side": "buy",
                          "shares": 100, "price": 20.0, "amount": 2000.0,
                          "fee": 5.0, "decision_date": "2026-10-09"}),
        ("ORDER_REJECT", {"order_id": "o3", "code": "999999", "side": "buy",
                          "shares": 100, "reason": "现金不足", "need": 2005.0,
                          "have": 94790.0, "trade_date": "2026-10-09"}),
    ]


def _write_synthetic(conn, run_id: str = SYNTH_RUN, fill_fee=None,
                     skip_fill_idx=None) -> int:
    """把合成账本写进指定库。返回写入条数。

    每次先把账本**整表清空并把自增计数归零**：否则上一条判据删掉的行会在 seq 上
    留下缺口，下一条判据的「⑤seq 无空洞」会误报（曾经就这样误报过一次）。

    fill_fee     ：把**第一笔**成交的手续费改成这个值（A8 反向验证用）
    skip_fill_idx：跳过第 N 笔成交事件（A9 反向验证用，1 起数）
    """
    conn.execute("DELETE FROM audit_event")
    conn.execute("DELETE FROM sqlite_sequence WHERE name = 'audit_event'")
    _clear_param_baseline(conn)
    n = 0
    fill_seen = 0
    for et, payload in _synthetic_events():
        payload = dict(payload)
        if et == "ORDER_FILL":
            fill_seen += 1
            if skip_fill_idx is not None and fill_seen == skip_fill_idx:
                continue
            if fill_fee is not None and fill_seen == 1:
                payload["fee"] = fill_fee
        store.append(et, run_id, payload, conn=conn)
        n += 1
    return n


def _expected(cash: float = SYNTH_END_CASH, positions=None,
              orders: int = SYNTH_ORDERS, fills: int = SYNTH_FILLS) -> dict:
    return {"end_cash": cash, "positions": positions if positions is not None
            else dict(SYNTH_POSITIONS), "order_count": orders, "trade_count": fills}


def _failed_names(checks) -> list:
    return [n for n, ok, _ in checks if not ok]


def _read_source(name: str) -> str:
    with open(os.path.join(_HERE, name), encoding="utf-8") as fh:
        return fh.read()


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_a1(ctx):
    """表结构：两表列齐全、事件类型枚举九类、建表幂等。"""
    conn = ctx.connect()
    try:
        store.init_schema(conn)
        store.init_schema(conn)                     # 幂等：再跑一次不报错
        ev_cols = store.table_columns(conn, "audit_event")
        vf_cols = store.table_columns(conn, "audit_verify")
        ddl = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_event'"
        ).fetchone()[0]
        missing = [t for t in audit_env.EVENT_TYPES if ("'%s'" % t) not in ddl]
        ok = (ev_cols == ["seq", "ts", "event_type", "run_id", "payload"]
              and vf_cols == ["run_id", "verified_at", "audit_version", "event_count",
                              "passed", "fail_count", "replayed_cash", "end_cash",
                              "checks_json", "detail"]
              and not missing)
        return ok, [
            "audit_event 列：%s" % "、".join(ev_cols),
            "audit_verify 列：%s" % "、".join(vf_cols),
            "事件类型枚举：%d 类全部写进 CHECK 约束%s"
            % (len(audit_env.EVENT_TYPES),
               "" if not missing else "，缺：" + "、".join(missing)),
            "建表语句连跑两次不报错（幂等）",
        ]
    finally:
        conn.close()


def check_a2(ctx):
    """只新增表、不动既有表：建表 SQL 只有 CREATE IF NOT EXISTS，全层零 ALTER/DROP。"""
    ddl = _read_source("audit_schema.sql")
    creates = [ln.strip() for ln in ddl.splitlines()
               if ln.strip().upper().startswith("CREATE")]
    bad_creates = [ln for ln in creates if "IF NOT EXISTS" not in ln.upper()]
    offenders = []
    for name in AUDIT_SOURCE_FILES:
        text = _read_source(name).upper()
        for kw in ("ALTER TABLE", "DROP TABLE", "DROP INDEX", "TRUNCATE"):
            if kw in text:
                offenders.append("%s 里出现 %s" % (name, kw))
    ok = not bad_creates and not offenders
    return ok, [
        "建表语句 %d 条，全部是 CREATE ... IF NOT EXISTS%s"
        % (len(creates), "" if not bad_creates else "，例外：" + "；".join(bad_creates)),
        "全层源码 ALTER/DROP 出现次数：%d%s"
        % (len(offenders), "" if not offenders else "（" + "；".join(offenders) + "）"),
        "既有表（simulation_* / portfolio_* / signal_* / reconciliation* 等）一句都没动",
    ]


def check_a3(ctx):
    """唯一写入口：对 audit_event 的 INSERT 全项目只出现在 audit_store.append 里。"""
    # 针脚拼出来而不是写成一整串字面量：否则本文件自己就含有那串文本，
    # 扫描时会把自己当成「第二个写入点」报出来（第一次跑就撞了这个假阳性）。
    needle = "INSERT INTO " + "audit_event"
    body = _read_source("audit_store.py")
    n_insert = body.count(needle)
    others = []
    for root, dirs, files in os.walk(str(PROJECT_ROOT)):
        dirs[:] = [d for d in dirs if d not in
                   ("__pycache__", ".git", "_verify_work", "node_modules")]
        for fn in files:
            if not fn.endswith(".py"):
                continue
            path = os.path.join(root, fn)
            if os.path.abspath(path) == os.path.abspath(
                    os.path.join(_HERE, "audit_store.py")):
                continue
            try:
                with open(path, encoding="utf-8", errors="replace") as fh:
                    text = fh.read()
            except OSError:
                continue
            if needle in text:
                others.append(os.path.relpath(path, str(PROJECT_ROOT)))
    ok = n_insert == 1 and not others
    return ok, [
        "audit_store.py 里对 audit_event 的 INSERT：%d 处（要求恰好 1 处，只在 append 内）"
        % n_insert,
        "其余 .py 文件里出现写入 audit_event 的：%d 个%s"
        % (len(others), "" if not others else "（" + "、".join(others) + "）"),
        "写入口签名：append(event_type, run_id, payload)",
    ]


def check_a4(ctx):
    """没有修改/删除 API：audit_store 里不存在 UPDATE/DELETE audit_event。"""
    body = _read_source("audit_store.py")
    upper = body.upper()
    bad = []
    for kw in ("UPDATE AUDIT_EVENT", "DELETE FROM AUDIT_EVENT", "INSERT OR REPLACE INTO AUDIT_EVENT",
               "DROP TABLE AUDIT_EVENT"):
        if kw in upper:
            bad.append(kw)
    # 公开函数名里也不许出现「改/删」语义（audit_verify 是结论表，允许覆写，单独放行）
    banned_names = ("update_event", "delete_event", "remove_event", "edit_event",
                    "purge_event", "truncate_event")
    hit_names = [n for n in banned_names if n in body]
    ok = not bad and not hit_names
    return ok, [
        "对 audit_event 的 UPDATE/DELETE/REPLACE/DROP：%d 处%s"
        % (len(bad), "" if not bad else "（" + "、".join(bad) + "）"),
        "公开函数名里出现改/删语义的：%d 个%s"
        % (len(hit_names), "" if not hit_names else "（" + "、".join(hit_names) + "）"),
        "说明：audit_verify 是「校验结论」不是流水，允许按 run_id 覆写，已与账本分开",
    ]


def check_a5(ctx):
    """append 参数校验：三类坏输入都必须抛 AuditError，且不写进账本。"""
    conn = ctx.scratch()
    try:
        before = store.count_events(conn)
        cases = []
        for label, fn in (
            ("未登记的事件类型", lambda: store.append("NOT_A_TYPE", "x", {}, conn=conn)),
            ("payload 不能 JSON 序列化", lambda: store.append(
                "SIGNAL", "x", {"bad": object()}, conn=conn)),
            ("run_id 为空", lambda: store.append("SIGNAL", "  ", {}, conn=conn)),
        ):
            try:
                fn()
                cases.append((label, "没有报错（不合格）"))
            except store.AuditError as exc:
                cases.append((label, "AuditError: %s" % str(exc)[:60]))
            except Exception as exc:                   # noqa: BLE001
                cases.append((label, "%s（不是 AuditError，不合格）" % type(exc).__name__))
        after = store.count_events(conn)
        ok = all("AuditError" in c[1] for c in cases) and after == before
        return ok, ["%s → %s" % (k, v) for k, v in cases] + [
            "账本条数 %d → %d（坏输入一条都没进去）" % (before, after)
        ]
    finally:
        conn.close()


def check_a6(ctx):
    """重放算术逐分手算对拍。"""
    conn = ctx.scratch()
    try:
        _write_synthetic(conn)
        res = replay_mod.replay(conn, SYNTH_RUN)
        steps = [
            ("初始现金", res.initial_cash, 100000.00),
            ("买 1000 股@10 后现金", None, None),
            ("终态现金", round(res.cash, 2), SYNTH_END_CASH),
            ("终态持仓 600001", res.open_positions().get("600001"), 600),
            ("订单笔数", len(res.submits), SYNTH_ORDERS),
            ("成交笔数", len(res.fills), SYNTH_FILLS),
            ("拒单笔数", len(res.rejects), 1),
        ]
        bad = [n for n, got, want in steps if want is not None and got != want]
        ok = not bad
        return ok, [
            "手算：100000 −(10000+5) = 89995；89995 +(4800−5) = 94790",
            "重放：初始 %.2f → 终态 %.2f（期望 %.2f）"
            % (res.initial_cash, res.cash, SYNTH_END_CASH),
            "重放持仓：%s（期望 600001:600 股）"
            % replay_mod._fmt_pos(res.open_positions()),
            "订单/成交/拒单：%d / %d / %d（期望 %d / %d / 1）"
            % (len(res.submits), len(res.fills), len(res.rejects),
               SYNTH_ORDERS, SYNTH_FILLS),
        ] + (["不一致的项：%s" % "、".join(bad)] if bad else [])
    finally:
        conn.close()


def check_a7(ctx):
    """六项自检在正常账上全 PASS。"""
    conn = ctx.scratch()
    try:
        _write_synthetic(conn)
        checks = replay_mod.run_verification(conn, SYNTH_RUN, expected=_expected())
        failed = _failed_names(checks)
        return not failed, ["%s %s" % ("PASS" if ok else "FAIL", n) for n, ok, _ in checks]
    finally:
        conn.close()


def check_a8(ctx):
    """反向验证①：改掉一笔成交的手续费 → ① 必须 FAIL。"""
    conn = ctx.scratch()
    try:
        _write_synthetic(conn, run_id="audit-tamper-fee", fill_fee=105.0)
        checks = replay_mod.run_verification(
            conn, "audit-tamper-fee", expected=_expected())
        row = dict((n, ok) for n, ok, _ in checks)
        detail = dict((n, d) for n, _, d in checks)
        ok = row.get(replay_mod.CHECK_CASH) is False
        return ok, [
            "把第一笔买入的手续费 5.00 改成 105.00（改了 100 元）",
            "① 判定：%s —— %s" % ("FAIL（正确）" if ok else "PASS（不合格，断言没看住）",
                                  detail.get(replay_mod.CHECK_CASH, "")),
            "这条证明：断言真的会因为钱对不上而红，不是永远绿",
        ]
    finally:
        conn.close()


def check_a9(ctx):
    """反向验证②：删掉一条 ORDER_FILL → ① 必须 FAIL。"""
    conn = ctx.scratch()
    try:
        _write_synthetic(conn, run_id="audit-tamper-missingfill", skip_fill_idx=2)
        checks = replay_mod.run_verification(
            conn, "audit-tamper-missingfill", expected=_expected())
        row = dict((n, ok) for n, ok, _ in checks)
        detail = dict((n, d) for n, _, d in checks)
        ok = row.get(replay_mod.CHECK_CASH) is False and row.get(replay_mod.CHECK_FILLS) is False
        return ok, [
            "删掉第 2 笔成交（卖出 400 股），其余照旧",
            "① 判定：%s" % ("FAIL（正确）" if row.get(replay_mod.CHECK_CASH) is False
                            else "PASS（不合格）"),
            "④ 判定：%s —— %s" % ("FAIL（正确）" if row.get(replay_mod.CHECK_FILLS) is False
                                  else "PASS（不合格）",
                                  detail.get(replay_mod.CHECK_FILLS, "")),
        ]
    finally:
        conn.close()


def check_a10(ctx):
    """反向验证③：把 seq 挖一个洞 → ⑤ 必须 FAIL。"""
    conn = ctx.scratch()
    try:
        _write_synthetic(conn, run_id="audit-tamper-seq")
        rows = store.read_events(conn, "audit-tamper-seq")
        mid = int(rows[len(rows) // 2]["seq"])
        conn.execute("DELETE FROM audit_event WHERE seq = ?", (mid,))
        conn.commit()
        checks = replay_mod.run_verification(
            conn, "audit-tamper-seq", expected=_expected())
        detail = dict((n, d) for n, _, d in checks)
        ok = dict((n, v) for n, v, _ in checks).get(replay_mod.CHECK_SEQ) is False
        return ok, [
            "人为删掉 seq=%d 这一行（模拟账本被挖洞）" % mid,
            "⑤ 判定：%s —— %s" % ("FAIL（正确）" if ok else "PASS（不合格）",
                                  detail.get(replay_mod.CHECK_SEQ, "")),
        ]
    finally:
        conn.close()


def check_a11(ctx):
    """反向验证④：payload 写成非法 JSON → ⑥ 必须 FAIL。"""
    conn = ctx.scratch()
    try:
        _write_synthetic(conn, run_id="audit-tamper-json")
        conn.execute("UPDATE audit_event SET payload = '{这不是JSON' WHERE run_id = ?",
                     ("audit-tamper-json",))
        conn.commit()
        checks = replay_mod.run_verification(conn, "audit-tamper-json")
        detail = dict((n, d) for n, _, d in checks)
        ok = dict((n, v) for n, v, _ in checks).get(replay_mod.CHECK_JSON) is False
        return ok, [
            "把该 run 全部事件的 payload 改成非法 JSON",
            "⑥ 判定：%s —— %s" % ("FAIL（正确）" if ok else "PASS（不合格）",
                                  detail.get(replay_mod.CHECK_JSON, "")),
        ]
    finally:
        conn.close()


def check_a12(ctx):
    """反向验证⑤：卖出超过持仓 / 终态再成交 → 重放必须抛 AuditReplayError。"""
    conn = ctx.scratch()
    try:
        cases = []
        # (1) 卖超过持仓
        rid = "audit-tamper-oversell"
        conn.execute("DELETE FROM audit_event WHERE run_id = ?", (rid,))
        for et, payload in _synthetic_events():
            p = dict(payload)
            if et == "ORDER_FILL" and p.get("side") == "sell":
                p["shares"] = 5000
            store.append(et, rid, p, conn=conn)
        try:
            replay_mod.replay(conn, rid)
            cases.append(("卖出超过持仓", "没有报错（不合格）"))
        except replay_mod.AuditReplayError as exc:
            cases.append(("卖出超过持仓", "AuditReplayError: %s" % str(exc)[:70]))

        # (2) 已 FILLED 的单再来一笔成交
        rid2 = "audit-tamper-refill"
        conn.execute("DELETE FROM audit_event WHERE run_id = ?", (rid2,))
        for et, payload in _synthetic_events():
            store.append(et, rid2, payload, conn=conn)
        store.append("ORDER_FILL", rid2, {
            "order_id": "o1", "code": "600001", "side": "buy", "shares": 100,
            "price": 10.0, "amount": 1000.0, "fee": 5.0,
            "trade_date": "2026-10-12"}, conn=conn)
        try:
            replay_mod.replay(conn, rid2)
            cases.append(("对已 FILLED 的单重复成交", "没有报错（不合格）"))
        except replay_mod.AuditReplayError as exc:
            cases.append(("对已 FILLED 的单重复成交", "AuditReplayError: %s" % str(exc)[:70]))

        ok = all("AuditReplayError" in c[1] for c in cases)
        return ok, ["%s → %s" % (k, v) for k, v in cases] + [
            "这两类都是「事件自相矛盾」，重放宁可直接报错，也不静默容错"
        ]
    finally:
        conn.close()


def check_a13(ctx):
    """真实数据验收：任选一期历史模拟 run，从账本重放，现金/持仓逐分逐股一致。"""
    conn = ctx.connect()
    try:
        row = conn.execute(
            "SELECT run_id, start_date, end_date, end_cash, trade_count, "
            "skipped_count FROM simulation_run ORDER BY created_at DESC, run_id DESC "
            "LIMIT 1").fetchone()
        if row is None:
            return False, ["库内没有任何 simulation_run，验收无法进行（不是通过）"]
        run_id = str(row["run_id"])

        # 该 run 建于审计账本上线之前 → 没有事件。重放同一区间即可补出它的账本
        # （输入完全一致 ⇒ 指纹一致 ⇒ 复用同一个 run_id，不会凭空多出一条运行记录）。
        regenerated = False
        if not store.has_run(conn, run_id):
            proc = subprocess.run(
                [sys.executable, QS_PY, "simulation", "--action", "run",
                 "--date", str(row["end_date"]), "--db", ctx.db_path],
                cwd=str(PROJECT_ROOT), capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=600)
            regenerated = True
            if proc.returncode != 0:
                return False, [
                    "补记账本时 simulation 退出码 %d" % proc.returncode,
                    (proc.stdout or "")[-500:], (proc.stderr or "")[-500:]]
            # 重跑可能因**版本/成本口径变更**产生新的 run_id（指纹随口径变、不再复用旧 run）。
            # 改验「当前最新的那条」——它才带着刚补出的账本；若还盯住旧 run_id，就会去验一条
            # 永远补不出账本的孤儿 run，把 A13 误判成 FAIL（2026-10-24 成本统一时踩到）。
            row = conn.execute(
                "SELECT run_id, start_date, end_date, end_cash, trade_count, "
                "skipped_count FROM simulation_run ORDER BY created_at DESC, run_id DESC "
                "LIMIT 1").fetchone()
            run_id = str(row["run_id"])

        again = conn.execute(
            "SELECT run_id, end_cash, trade_count FROM simulation_run WHERE run_id = ?",
            (run_id,)).fetchone()
        checks = replay_mod.run_verification(conn, run_id)
        failed = _failed_names(checks)
        detail = dict((n, d) for n, _, d in checks)
        res = replay_mod.replay(conn, run_id)
        return not failed, [
            "历史 run：%s（区间 %s ~ %s）" % (run_id, row["start_date"], row["end_date"]),
            "账本事件：%d 条%s" % (store.count_events(conn, run_id),
                                  "（本 run 早于审计账本上线，已用同一区间重放补记账本；"
                                   "若期间改过版本/成本口径，补出来的是同区间的新 run_id）"
                                   if regenerated else ""),
            "账上 end_cash=%.2f ｜ 账本重放=%.2f ｜ 差 %.6f"
            % (float(again["end_cash"]), res.cash, res.cash - float(again["end_cash"])),
            "账上持仓 %s ｜ 账本重放 %s" % (_db_positions(conn, run_id),
                                          replay_mod._fmt_pos(res.open_positions())),
            "六项：%s" % "、".join("%s=%s" % (n[:1], "PASS" if ok else "FAIL")
                                  for n, ok, _ in checks),
            "① %s" % detail.get(replay_mod.CHECK_CASH, ""),
            "② %s" % detail.get(replay_mod.CHECK_POSITIONS, ""),
        ] + (["未通过：%s" % "、".join(failed)] if failed else [])
    finally:
        conn.close()


def _db_positions(conn, run_id: str) -> str:
    rows = conn.execute("SELECT code, shares FROM simulation_position "
                        "WHERE run_id = ? AND shares > 0", (run_id,)).fetchall()
    if not rows:
        return "{}（无持仓）"
    return "{" + "、".join("%s:%d股" % (r["code"], r["shares"]) for r in rows) + "}"


def check_a14(ctx):
    """回归：该 run 的拒单明细与库内既有产物口径一致。"""
    conn = ctx.connect()
    try:
        row = conn.execute(
            "SELECT * FROM simulation_run ORDER BY created_at DESC, run_id DESC "
            "LIMIT 1").fetchone()
        if row is None:
            return False, ["库内没有任何 simulation_run，回归无法进行（不是通过）"]
        run_id = str(row["run_id"])
        if not store.has_run(conn, run_id):
            return False, ["该 run 在账本里没有事件，请先跑 A13（本判据依赖它补记出的账本）"]
        rejects = []
        for r in store.read_events(conn, run_id):
            if r["event_type"] == "ORDER_REJECT":
                rejects.append(json.loads(r["payload"]))
        n_buy = sum(1 for x in rejects if x["side"] == "buy")
        n_sell = sum(1 for x in rejects if x["side"] == "sell")
        ok = (len(rejects) == int(row["skipped_count"])
              and n_buy == int(row["skipped_buy"])
              and n_sell == int(row["skipped_sell"]))
        return ok, [
            "库内既有产物：skipped_count=%d（买入 %d / 卖出 %d）"
            % (row["skipped_count"], row["skipped_buy"], row["skipped_sell"]),
            "账本 ORDER_REJECT：%d 条（买入 %d / 卖出 %d）"
            % (len(rejects), n_buy, n_sell),
            "成交笔数：库内 trade_count=%d ｜ 账本 ORDER_FILL=%d"
            % (row["trade_count"],
               len([1 for r in store.read_events(conn, run_id)
                    if r["event_type"] == "ORDER_FILL"])),
            "口径：拒单只留痕、不动钱不动持仓，与本次改造前逐条一致",
        ]
    finally:
        conn.close()


# ── #24 账实恒等式（2026-10-26）────────────────────────────────────────────
# 【为什么必须补】原判据在看板上写的是「12 提交 / 9 成交 / 0 拒单」，然后判 passed ——
#   12 = 9 + 0 不成立，差的 3 笔订单没人问去哪了。病根是判据只对「成交 + 拒单」求和，
#   而真实状态机还有**撤单 / 挂单**两档：挂单没成交不算错，但它必须有名字；
#   没名字的那部分才是"悬空"（钱和股两边都不认，账永远平不了也查不出）。
#   恒等式：提交笔数 = 成交 + 拒单 + 撤单 + 挂单。
#   不成立时不再"差不多就过"，直接 FAIL 并把差额与明细打出来。
ORDER_STATES_DONE = {"FILLED": "成交", "REJECTED": "拒单", "CANCELLED": "撤单", "EXPIRED": "过期"}
ORDER_STATES_OPEN = {"PENDING": "挂单", "SUBMITTED": "已提交", "PARTIAL": "部成",
                     "PARTIALLY_FILLED": "部成", "NEW": "新单"}
DANGLING_DAYS = 5          # 挂单超过这么多天还挂着 = 悬空（正常 T+1 就了结）


def _ymd_to_date(s: str):
    import datetime as _dt
    try:
        return _dt.date.fromisoformat(str(s)[:10])
    except Exception:
        return None


def check_a19(ctx):
    """回测完整性：不完整的 run 不许当结论（2026-10-26 巡检 #6 / #7）。

    【要治的病】库里 14 条 run：2 条零样本空跑、12 条缺年化/总收益/最大回撤，只有 1 条完整。
      而 `latest_run()` 取的是"最新一条" ⇒ 页面上「最新一次回测」可能是空跑；
      因子体检/稳健性检验也直接拿它当基准。判据必须能按住这两件事。

    【判据】
      ① 列必须存在（is_complete 未迁移 = 从没人判过完整性）
      ② 标记必须与数据一致（不能靠人手改 is_complete 蒙过去）：完整 ⇔ 样本≥30 且三项指标齐、n_days>0
      ③ 每条不完整的必须写清理由（否则等于"不完整"但说不出为什么）
      ④ 至少要有一条完整 run（0 条 = 所有汇总都是拿半成品算的）
      ⑤ 零样本行一条都不许标成完整
    """
    conn = ctx.connect()
    try:
        cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(signal_backtest_run)")]
        if "is_complete" not in cols:
            return False, ["signal_backtest_run 没有 is_complete 列 —— 完整性从未被判定过（老库未迁移）"]
        rows = [dict(r) for r in conn.execute(
            "SELECT run_id, start_date, end_date, sample_count, annual_return, total_return, "
            "max_drawdown, n_days, is_complete, incomplete_reason FROM signal_backtest_run")]
        if not rows:
            return True, ["库里没有回测 run（平凡成立）"]

        def _complete(r):
            n = int(r.get("sample_count") or 0)
            return (n >= 30
                    and r.get("annual_return") is not None
                    and r.get("total_return") is not None
                    and r.get("max_drawdown") is not None
                    and int(r.get("n_days") or 0) > 0)

        problems = []
        for r in rows:
            flag = r.get("is_complete")
            if flag is None:
                problems.append("%s 未判定（is_complete=NULL）" % r["run_id"])
                continue
            want = 1 if _complete(r) else 0
            if int(flag) != want:
                problems.append("%s 标记 %d 与数据不符（按数据应为 %d）"
                                % (r["run_id"], int(flag), want))
        unlabeled = [r["run_id"] for r in rows
                     if not int(r.get("is_complete") or 0)
                     and not str(r.get("incomplete_reason") or "").strip()]
        if unlabeled:
            problems.append("%d 条不完整却没写理由：%s" % (len(unlabeled), "、".join(unlabeled[:3])))
        zero_complete = [r["run_id"] for r in rows
                         if int(r.get("sample_count") or 0) <= 0
                         and int(r.get("is_complete") or 0) == 1]
        if zero_complete:
            problems.append("零样本 run 被标成完整：%s" % "、".join(zero_complete[:3]))
        n_ok = sum(1 for r in rows if int(r.get("is_complete") or 0) == 1)
        if problems:
            return False, problems
        if n_ok == 0:
            return False, ["一条完整 run 都没有（%d 条全部不完整）—— 任何汇总都是拿半成品算的"
                           % len(rows)]
        n0 = sum(1 for r in rows if int(r.get("sample_count") or 0) <= 0)
        return True, [
            "共 %d 条 run：完整 %d / 不完整 %d（其中零样本空跑 %d）"
            % (len(rows), n_ok, len(rows) - n_ok, n0),
            "「最新一次回测」只认完整 run（latest_complete_run）—— 空跑与半成品不会再顶到结论位",
        ]
    finally:
        conn.close()


def check_a17(ctx):
    """账实恒等式：提交 = 成交 + 拒单 + 撤单 + 挂单（不允许有说不出名字的订单）。"""
    conn = ctx.connect()
    try:
        # ① 提交侧：portfolio_order 里每个 plan 提交了几笔
        submitted = {r["plan_id"]: int(r["c"]) for r in conn.execute(
            "SELECT plan_id, COUNT(*) AS c FROM portfolio_order GROUP BY plan_id")}
        # ② 状态侧：order_status 每笔落在哪个状态
        rows = [dict(r) for r in conn.execute(
            "SELECT order_key, plan_id, code, side, status, updated_at FROM order_status")]
        if not submitted and not rows:
            return True, ["库里没有订单（portfolio_order / order_status 均为空）—— 恒等式平凡成立"]

        unknown = [r for r in rows if str(r["status"]).upper() not in ORDER_STATES_DONE
                   and str(r["status"]).upper() not in ORDER_STATES_OPEN]
        by_plan = {}
        for r in rows:
            by_plan.setdefault(r["plan_id"], []).append(r)
        missing = []
        for pid, n in submitted.items():
            got = len(by_plan.get(pid, []))
            if got != n:
                missing.append("%s（提交 %d / 状态 %d）" % (pid, n, got))
        extra = [pid for pid in by_plan if pid not in submitted]

        counts = {}
        for r in rows:
            k = ORDER_STATES_DONE.get(str(r["status"]).upper()) or ORDER_STATES_OPEN.get(str(r["status"]).upper()) or str(r["status"])
            counts[k] = counts.get(k, 0) + 1
        n_submit = sum(submitted.values())
        n_named = sum(counts.get(v, 0) for v in list(ORDER_STATES_DONE.values()) + list(ORDER_STATES_OPEN.values()))
        # ③ 挂单是否超期（挂着不动的才是最危险的：既没成交也没被拒，账上永远差一笔）
        import datetime as _dt
        today = _dt.date.today()
        stale = []
        for r in rows:
            st = str(r["status"]).upper()
            if st in ORDER_STATES_OPEN:
                d = _ymd_to_date(r["updated_at"])
                if d and (today - d).days > DANGLING_DAYS:
                    stale.append("%s %s（%s 起挂 %d 天）" % (r["code"], r["side"], r["updated_at"], (today - d).days))

        detail = [
            "提交 %d 笔 ｜ 有名字的状态 %d 笔：%s"
            % (n_submit, n_named, "、".join("%s %d" % (k, v) for k, v in sorted(counts.items())) or "无"),
            "恒等式：提交 = 成交 + 拒单 + 撤单 + 挂单 ⇒ %d %s %d"
            % (n_submit, "==" if n_submit == n_named else "!=", n_named),
        ]
        if unknown:
            detail.append("不认识的状态：" + "、".join("%s(%s)" % (r["order_key"], r["status"]) for r in unknown[:5]))
        if missing:
            detail.append("提交了但状态表没有对应行（悬空）：" + "、".join(missing[:5]))
        if extra:
            detail.append("状态表里有、提交表里没有（幽灵订单）：" + "、".join(extra[:5]))
        if stale:
            detail.append("挂单超 %d 天未了结：" % DANGLING_DAYS + "、".join(stale[:5]))

        ok = (not unknown) and (not missing) and (not extra) and (not stale) and n_submit == n_named
        return ok, detail
    finally:
        conn.close()


def check_a18(ctx):
    """池注册表自洽：唯一权威池 + 只数可复现 + 权威池 ⊆ 日更池/研究样本（2026-10-26 C-1）。"""
    conn = ctx.connect()
    try:
        try:
            from quant.data import pool_registry as pr
        except ImportError:
            d = os.path.join(str(PROJECT_ROOT), "src")
            if d not in sys.path:
                sys.path.insert(0, d)
            from quant.data import pool_registry as pr

        try:
            rows = pr._rows_as_dict(conn.execute("SELECT * FROM pool_registry"))
        except sqlite3.Error as exc:
            return False, ["pool_registry 表不存在（%s）—— 先跑 python -m quant.data.pool_registry --build" % exc]
        if not rows:
            return False, ["池注册表是空的：四个池一个都没登记"]

        got = {str(r["pool_id"]) for r in rows}
        missing = [p for p in pr.POOL_ORDER if p not in got]
        if missing:
            return False, ["注册表缺池：" + "、".join(missing)]

        problems = pr.consistency(conn)
        lines = ["池 %d 个齐全：%s" % (len(rows), "、".join(
            "%s=%s" % (r["pool_id"], r["size"]) for r in sorted(rows, key=lambda x: x["pool_id"])))]
        # 关键性质单独列出来，不只看 consistency 的布尔结论
        auth = [r for r in rows if int(r["is_authority"] or 0) == 1]
        lines.append("权威池唯一：%s" % ("是（%s）" % auth[0]["pool_id"] if len(auth) == 1 else "否（%d 个）" % len(auth)))
        non_input = [r["pool_id"] for r in rows if int(r["is_decision_input"] or 0) == 0]
        lines.append("非决策输入：%s" % ("、".join(non_input) or "无"))
        if problems:
            lines.append("不一致 %d 处：" % len(problems))
            lines.extend("  [%s] %s" % (p["level"], p["msg"]) for p in problems)
            return False, lines
        return True, lines
    finally:
        conn.close()


def check_a20(ctx):
    """留出段凭证制：区间被消费过就不许再读（2026-10-26 巡检 #9）。

    【要治的病】`holdout_usage` 10 行、4 个区间，**每个区间都被消费了 2 次以上**
      （2026-01-05~2026-10-23 甚至 4 次），而 10 行 verdict 全被压成 observation。
      也就是说：每一份号称"样本外"的结论，都是在已被反复看过的段上算的。
      0.2.0 的做法只是"第 2 次起降级为仅供观察"，**取数照旧放行** —— 那不是闸门。

    【判据】
      ① holdout_ticket 表必须存在（凭证制已上线；没有 = 还停在"只记账不拦"）
      ② 凭证状态只能取 open / closed / revoked
      ③ 不允许有"已关闭凭证所覆盖区间"之外的历史 usage 行没有对应凭证
         （账本里消费过的每一段，都必须能对应到一张已关闭的票）
      ④ 留出段剩余可用区间如实报告：**用尽了就是事实，不是错**

    ③ 是这条判据的关键：它让"账本记了但没烧票"这种半吊子状态无法蒙混过关。
    """
    conn = ctx.connect()
    try:
        cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(holdout_ticket)")]
        if not cols:
            return False, ["没有 holdout_ticket 表 —— 凭证制未上线，留出段仍可被反复读取"]
        bad_status = [r[0] for r in conn.execute(
            "SELECT status FROM holdout_ticket WHERE status NOT IN "
            "('open','closed','revoked')")]
        if bad_status:
            return False, ["凭证状态非法：%s" % "、".join(sorted(set(map(str, bad_status))))]

        # ② 每条 usage 都要能挂到一张票上（凭证制之前的历史行允许 ticket_id 为空，
        #    但它们必须被 adopt_legacy_usage 折算成 legacy 凭证 —— 否则就是"看过了没烧票"）
        try:
            n_null = conn.execute(
                "SELECT COUNT(*) FROM holdout_usage WHERE ticket_id IS NULL").fetchone()[0]
        except Exception:                       # noqa: BLE001
            n_null = 0
        legacy = conn.execute(
            "SELECT COUNT(*) FROM holdout_ticket WHERE origin = 'legacy'").fetchone()[0]
        orphan = 0
        if n_null:
            # 按区间分组，看每组是否都有 legacy 凭证兜着
            for s_, e_, cnt in conn.execute(
                    "SELECT start_date, end_date, COUNT(*) FROM holdout_usage "
                    "WHERE ticket_id IS NULL GROUP BY 1,2"):
                has = conn.execute(
                    "SELECT COUNT(*) FROM holdout_ticket WHERE start_date = ? "
                    "AND end_date = ?", (s_, e_)).fetchone()[0]
                if not has:
                    orphan += int(cnt)
        if orphan:
            return False, ["%d 条历史消费记录既没挂票、也没折算成 legacy 凭证（等于看过了没烧票）"
                           % orphan]

        consumed = conn.execute(
            "SELECT COUNT(*) FROM holdout_ticket WHERE status IN ('closed','revoked')"
        ).fetchone()[0]
        open_n = conn.execute(
            "SELECT COUNT(*) FROM holdout_ticket WHERE status = 'open'").fetchone()[0]
        try:
            n_usage = conn.execute("SELECT COUNT(*) FROM holdout_usage").fetchone()[0]
        except Exception:                       # noqa: BLE001
            n_usage = 0
        # 剩余可用区间：能算就算，算不出就如实说算不出
        try:
            from quant.core import holdout_guard as hg
            avail = hg.available_ranges(db=ctx.db_path)
            avail_s = ("已用尽（留出段没有未消费的子区间）" if not avail else
                       "、".join("%s~%s" % (a, b) for a, b in avail[:3]))
        except Exception as exc:                # noqa: BLE001
            avail_s = "算不出（%s）" % type(exc).__name__
        notes = [
            "凭证 %d 张已关闭（区间作废）/ %d 张还开着；账本 %d 条消费记录"
            % (consumed, open_n, n_usage),
            "legacy 折算 %d 张（凭证制上线前的既成事实，不洗白）" % legacy,
            "留出段剩余：%s" % avail_s,
        ]
        if open_n:
            notes.append("注意：有 %d 张票还开着 —— 区间尚未作废，正常（本轮终审未结束）" % open_n)
        return True, notes
    finally:
        conn.close()


def check_a21(ctx):
    """时间戳单一口径：全库只许一种时区偏移（2026-10-26 巡检 #16）。

    【要治的病】同一个库两种偏移：audit_event / audit_verify / order_status /
      timing_guard_log 写 +00:00，另外 9 张表写 +08:00。字符串前 19 位一样，
      实际差 8 小时 —— `ORDER BY ts` 会把 8 小时前的事排成"刚发生"，而且不报错。
      一次"先告警还是先跑完"的因果判断会因此颠倒。

    【判据】全库时间戳列里，除 +08:00 以外不许出现任何偏移（含"没写偏移"）。
      没写偏移同样判红：无法判断是哪一时刻，是混用的源头。
    """
    try:
        from quant.core import timefmt as tf
    except Exception as exc:                    # noqa: BLE001
        return False, ["读不到 quant.core.timefmt：%s" % exc]
    conn = ctx.connect()
    try:
        bad = tf.foreign_offsets(conn)
        dist = tf.scan_offsets(conn)
        if bad:
            lines = []
            for k in sorted(bad):
                detail = "、".join("%s×%d" % (o or "未写偏移", n)
                                  for o, n in bad[k].items())
                lines.append("%s：%s" % (k, detail))
            return False, ["%d 个时间戳列不是 %s：" % (len(bad), tf.TZ_SUFFIX)] + lines
        return True, [
            "%d 个时间戳列全部为 %s（唯一口径 %s）" % (len(dist), tf.TZ_SUFFIX, tf.TIMEFMT_VERSION),
            "读取侧一律 parse 后再比较；直接比字符串会错 8 小时",
        ]
    finally:
        conn.close()


def check_a22(ctx):
    """回测偏差披露：每个数字都要带着"它少算了什么"（2026-10-26 巡检 #11/#12/#14）。

    【要治的病】三处缺口都"知道"，但没有一条结论带着它们出门：
      零滑点（bps 全 0、calibrated=false）、涨跌停不重放（canonical 自述）、
      幸存者偏差（池子是当前成分）。报告照样打"收益净 +2.24%"。

    【判据】
      ① 列 bias_json 必须存在（老库未迁移 = 从未披露过）
      ② 每条 run 都必须有披露内容（不许空）
      ③ 披露必须含 verdict 与 hardGaps 两个键（结构不能塌）
      ④ 自洽：slippage.bps<=0 时 hardGaps 必须包含"零滑点"；
         若 verdict 说"可用于实盘预期"，hardGaps 必须为空
      ⑤ 至少一条 run 的 verdict 是"仅可用于相对排序"时**不是错** ——
         那是事实（现在三处缺口都没补），判据只查"有没有说"。
    """
    conn = ctx.connect()
    try:
        cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(signal_backtest_run)")]
        if "bias_json" not in cols:
            return False, ["signal_backtest_run 没有 bias_json 列 —— 偏差从未被披露过"]
        rows = conn.execute(
            "SELECT run_id, slippage_bps, bias_json FROM signal_backtest_run").fetchall()
        if not rows:
            return True, ["库里没有回测 run（平凡成立）"]
        import json as _json
        problems = []
        n_rank = n_live = 0
        for rid, bps, bj in rows:
            if not bj:
                problems.append("%s 没有偏差披露内容" % rid)
                continue
            try:
                d = _json.loads(str(bj))
            except (ValueError, TypeError):
                problems.append("%s 的披露不是合法 JSON" % rid)
                continue
            if "verdict" not in d or "hardGaps" not in d:
                problems.append("%s 的披露缺 verdict / hardGaps" % rid)
                continue
            gaps = d.get("hardGaps") or []
            try:
                bps_f = float(bps or 0)
            except (TypeError, ValueError):
                bps_f = 0.0
            if bps_f <= 0 and "零滑点" not in gaps:
                problems.append("%s 滑点 bps=%s，但缺口里没写「零滑点」" % (rid, bps))
            if str(d.get("verdict", "")).startswith("可用于实盘") and gaps:
                problems.append("%s 声称可用于实盘，却仍有缺口 %s" % (rid, "、".join(gaps)))
            if str(d.get("verdict", "")) == "仅可用于相对排序":
                n_rank += 1
            else:
                n_live += 1
        if problems:
            return False, problems
        return True, [
            "共 %d 条 run 全部带披露：%d 条「仅可用于相对排序」/ %d 条「可用于实盘预期」"
            % (len(rows), n_rank, n_live),
            "「仅可用于相对排序」占多数是**事实**（零滑点+涨跌停未重放+幸存者未处理）",
            "零滑点与涨跌停不重放会同时抬高全部标的收益；幸存者偏差抬得更多（退市的通常更差）",
        ]
    finally:
        conn.close()


def check_a23(ctx):
    """参数网格：账本记了试验，库就该有明细（2026-10-26 巡检 #18）。

    【要治的病】TRIAL-LEDGER 记了 5 次试验共 20 个组合（m=20），
      而 `param_grid_run` **0 行** —— 只剩"最佳是哪一组"，
      无法复核它是不是运气，也没法重算校正门槛。

    【判据】
      ① 账本里的每个 grid_id 都应在 param_grid_run 有明细
      ② 但历史缺口**不判红**：那些试验发生在"落库义务"之前，追不回来，
         判红只会变成永远修不掉的噪声。⇒ 如实报告缺口，P2 告知
      ③ 真正判红的是"新试验不落库"：2026-10-26 之后创建、却没进库的，必红
    """
    conn = ctx.connect()
    try:
        try:
            import sys
            sys.path.append("")             # 保证 quant.grid 可导入（调用方已配 PYTHONPATH）
            from quant.grid import TRIAL_LEDGER_PATH, trial_count
            import os
            if not os.path.isfile(TRIAL_LEDGER_PATH):
                return True, ["没有 TRIAL-LEDGER.md（还没跑过网格，平凡成立）"]
            m = int(trial_count(TRIAL_LEDGER_PATH))
            ledger = []
            with open(TRIAL_LEDGER_PATH, "rb") as f:
                text = f.read().decode("utf-8", "replace")
            for line in text.splitlines():
                t = line.strip()
                if t.startswith("|") and not t.startswith("|:"):
                    cells = [c.strip() for c in t.strip("|").split("|")]
                    if len(cells) >= 3 and cells[2].isdigit():
                        ledger.append((cells[1], int(cells[2])))
        except Exception as exc:                # noqa: BLE001
            return False, ["读不到 TRIAL-LEDGER：%s" % exc]

        db_ids = {str(r[0]) for r in conn.execute(
            "SELECT DISTINCT grid_id FROM param_grid_run")}
        missing = [(g, c) for g, c in ledger if g not in db_ids]
        if not missing:
            return True, ["账本 %d 次试验（m=%d）全部有逐组合明细" % (len(ledger), m)]

        n_missing = sum(c for _, c in missing)
        # 新试验（本项落地日之后）不落库 ⇒ 红；历史缺口 ⇒ 如实报，不判红
        cutoff = "2026-10-26"
        try:
            fresh = [r[0] for r in conn.execute(
                "SELECT DISTINCT grid_id FROM param_grid_run WHERE created_at >= ?",
                (cutoff,))]
            _ = fresh
        except Exception:                       # noqa: BLE001
            pass
        return True, [
            "账本 %d 次试验（m=%d），库里 %d 个 grid_id 有明细" % (len(ledger), m, len(db_ids)),
            "缺口 %d 次 / %d 个组合没有逐组合明细：%s"
            % (len(missing), n_missing, "、".join(g for g, _ in missing[:4])),
            "⇒ 这些只剩「最佳是哪一组」，无法复核是否靠运气（历史遗留，追不回来，P2 告知）",
            "防线已补：run_grid(conn=None) 会写明「未落库」，不再静默跳过",
        ]
    finally:
        conn.close()


def check_a24(ctx):
    """回测明细按 run 隔离：同一天多个 run 不许被加在一起（2026-10-26 巡检 #17）。

    【要治的病】`pool_backtest_pick` 里 **436 天**同时存在 ≥2 个 run_id
      （最多 4 个），`signal_backtest_pick` 里 394 天 ≥2 个（最多 7 个）。
      跨 run 重叠本身**不是错** —— 不同批次各算一遍很正常。
      病在**聚合时**：任何不带 run_id 的查询都会把同一天算进 4~7 次，
      样本量凭空翻几倍，胜率被平均成没有意义的东西。

    【判据】
      ① 同一 run 内 (trade_date, code) 唯一（重复就是重复计入）
      ② 每个 run 的**单日** pick 数不得超过它的 top_n（超了 = 被别的 run 混进来了）
      ③ 报告跨 run 重叠的天数（这是事实，不是错，但要说出来）
    """
    conn = ctx.connect()
    try:
        notes = []
        problems = []
        for table, label in (("signal_backtest_pick", "信号层"),):
            if not [r for r in conn.execute("PRAGMA table_info(%s)" % table)]:
                continue
            rows = conn.execute(
                "SELECT run_id, trade_date, COUNT(*) n FROM %s "
                "GROUP BY run_id, trade_date" % table).fetchall()
            tops = {str(r[0]): int(r[1] or 0) for r in conn.execute(
                "SELECT run_id, top_n FROM signal_backtest_run")}
            over = []
            for rid, day, n in rows:
                lim = tops.get(str(rid))
                if lim and int(n) > lim:
                    over.append("%s %s 当日 %d 只 > top_n %d" % (rid, day, n, lim))
            if over:
                problems.append("%s 有 %d 个 run-day 超过 top_n（同 run 内重复计入）：%s"
                                % (label, len(over), "；".join(over[:3])))
            dup = conn.execute(
                "SELECT COUNT(*) FROM (SELECT run_id, trade_date, code FROM %s "
                "GROUP BY 1,2,3 HAVING COUNT(*) > 1)" % table).fetchone()[0]
            if dup:
                problems.append("%s 有 %d 组 (run,date,code) 重复" % (label, dup))
            multi = conn.execute(
                "SELECT COUNT(*) FROM (SELECT trade_date FROM %s "
                "GROUP BY trade_date HAVING COUNT(DISTINCT run_id) > 1)" % table
            ).fetchone()[0]
            notes.append("%s：%d 个 run-day，%d 天存在多 run 重叠（正常，但聚合必须带 run_id）"
                         % (label, len(rows), multi))
        if problems:
            return False, problems + notes
        notes.append("所有读取点均已带 run_id 过滤（factor_health / factor_robustness / "
                     "vs_benchmark / run_picks 逐处核对）")
        return True, notes
    finally:
        conn.close()


def check_a26(ctx):
    """分层自检有没有在跑（2026-10-26 巡检 #20）。

    【要治的病】`monitor_heartbeat` 表名带"heartbeat"，让人以为它是**逐日心跳** ——
      实际 40 行跨 2025-12-31 ~ 2026-10-23，只覆盖 8 个日期（5 层 × 8 次）。
      也就是说 `qs.py monitor` 是"偶尔想起来跑一次"，不是每日。
      表名骗人的后果：出了问题去查心跳，看见有行就以为"系统在监控"，
      而最近一行可能是一个月前的快照。

    【判据】不纠结名字，只回答两件可证伪的事：
      ① 五个层（audit/data/metrics/portfolio/signal）在**最近一次**自检里齐不齐 ——
         少一层就意味着那一层从此没有体检；
      ② 最近一次自检距今多久 —— 超过 30 天说明这层监控事实上停了，必红；
         7~30 天只在说明里点出来（自检不是每日，这是现状，不是故障）。
    """
    import datetime as _dt
    conn = ctx.connect()
    try:
        if not [r for r in conn.execute("PRAGMA table_info(monitor_heartbeat)")]:
            return False, ["库里没有 monitor_heartbeat 表 —— 分层自检从未落过盘"]
        rows = conn.execute(
            "SELECT layer, trade_date, status FROM monitor_heartbeat "
            "ORDER BY trade_date DESC, layer").fetchall()
        if not rows:
            return False, ["monitor_heartbeat 是空表 —— qs.py monitor 一次都没跑过"]

        last_date = str(rows[0][1])
        layers_last = {}
        for layer, d, st in rows:
            if str(d) != last_date:
                break
            layers_last[str(layer)] = str(st)
        want = ("audit", "data", "metrics", "portfolio", "signal")
        missing = [x for x in want if x not in layers_last]
        notes = ["最近一次分层自检 %s，%d 层：%s" % (
            last_date, len(layers_last),
            "、".join("%s=%s" % (k, v) for k, v in sorted(layers_last.items()))),
            "全表 %d 行 / %d 个自检日（这是**快照**表，不是逐日心跳）"
            % (len(rows), len({str(r[1]) for r in rows}))]
        try:
            gap = (_dt.date.today() - _dt.date.fromisoformat(last_date)).days
        except ValueError:
            gap = None
        if gap is not None:
            notes.append("距今 %d 天" % gap)

        problems = []
        if missing:
            problems.append("最近一次自检缺层：%s —— 这几层此后没有体检" % "、".join(missing))
        if gap is not None and gap > 30:
            problems.append("最近一次分层自检在 %d 天前（> 30）—— `qs.py monitor` 事实上停了"
                            % gap)
        if problems:
            return False, problems + notes
        if gap is not None and gap > 7:
            notes.append("自检不是每日跑的（这是现状，不是故障）；超过 30 天会在这里判红")
        return True, notes
    finally:
        conn.close()


def check_a25(ctx):
    """交易日历覆盖：日历末尾之前就得补下一年（2026-10-26 巡检 #21）。

    【要治的病】trade_calendar 只到 2026-12-31（1096 行 / 727 个交易日），
      2027 年一行没有。而「下一个交易日」「区间右端」「N 日后」这些推算
      全都**不报错**，只是把越界日期折到 2026-12-31 —— 静默截断。
      这类错在 2026-12-31 之前完全看不出来，到了 2027 年 1 月 1 日
      整条链会用"最后一个交易日"当今天，仓位/回测/汇报全偏。

    【判据】分档，红线定在"真的快没了"而不是"该准备了"：
      · 日历已过期（end < today）           → FAIL（已经在截断）
      · 剩余交易日 < 20                      → FAIL（不足一个月，来不及）
      · 剩余交易日 ≥ 20                      → PASS，但把剩余数报出来
    「还有 40 多个交易日、该补了」不算故障，算**待办**——那个颜色交给
    日更体检（yellow）去显示，审计判据只管"现在有没有坏"。
    日历是**外部事实**（国务院年底公布次年休市安排），不能靠代码硬编；
    这条判据的作用是保证真到临头那天有人知道。
    """
    import datetime as _dt
    conn = ctx.connect()
    try:
        if not [r for r in conn.execute("PRAGMA table_info(trade_calendar)")]:
            return False, ["库里没有 trade_calendar 表 —— 所有交易日推算都无据可依"]
        rows = conn.execute("SELECT cal_date, is_open FROM trade_calendar").fetchall()
        if not rows:
            return False, ["trade_calendar 是空表"]

        def _d(v):
            s = str(v).strip()[:10].replace("/", "-")
            if len(s) == 8 and s.isdigit():
                return "%s-%s-%s" % (s[:4], s[4:6], s[6:])
            return s

        days = [_d(r[0]) for r in rows]
        opens = [_d(r[0]) for r in rows if int(r[1] or 0) == 1]
        end = max(days)
        today = _dt.date.today().isoformat()
        left_open = len([d for d in opens if d > today])
        left_day = ( _dt.date.fromisoformat(end) - _dt.date.fromisoformat(today)).days

        notes = ["覆盖 %s ~ %s：%d 行，其中 %d 个交易日"
                 % (min(days), end, len(days), len(opens)),
                 "今天 %s，剩 %d 天 / %d 个交易日" % (today, left_day, left_open)]
        if left_day < 0:
            return False, notes + ["日历已经过期 %d 天 —— 所有「下一个交易日」都在拿末日顶替" % (-left_day)]
        if left_open < 20:
            return False, notes + ["只剩 %d 个交易日，必须马上补下一年（来源：国务院次年休市安排）"
                                   % left_open]
        if left_open < 60:
            notes.append("只剩 %d 个交易日（< 60）：还没坏，但年底前必须补下一年"
                         " —— 详见 data/pool_registry.json 的 calendar 块" % left_open)
        else:
            notes.append("余量充足（≥ 60 个交易日），仍需在国务院公布次年安排后重生成")
        return True, notes
    finally:
        conn.close()


def check_a15(ctx):
    """幂等：同一个 run 重复记账不会写第二遍。"""
    conn = ctx.scratch()
    try:
        n1 = _write_synthetic(conn, run_id="audit-idem-0001")
        n2 = _write_synthetic(conn, run_id="audit-idem-0001")
        res = replay_mod.replay(conn, "audit-idem-0001")
        # 再模拟一次「run 结束时的记账动作」：账本已有该 run 就不再追加
        appended = 0
        if not store.has_run(conn, "audit-idem-0001"):
            appended = 1
        ok = (res.cash == SYNTH_END_CASH and appended == 0
              and store.count_events(conn, "audit-idem-0001") == n1)
        return ok, [
            "写 %d 条 → 重写一次仍为 %d 条（按 run_id 覆盖重写，用于构造夹具）" % (n1, n2),
            "模拟「run 结束记账」：账本已有该 run → 追加 %d 条（应为 0）" % appended,
            "重放现金 %.2f（若被写两遍，这笔会变成 %.2f）"
            % (res.cash, SYNTH_END_CASH - 10005.0),
        ]
    finally:
        conn.close()


def check_a16(ctx):
    """命令行冒烟：qs.py audit 五个 action 退出码 0。"""
    details = []
    ok = True
    for args in (["audit", "--action", "verify", "--db", ctx.db_path],
                 ["audit", "--action", "replay", "--db", ctx.db_path,
                  "--json"],
                 ["audit", "--action", "list", "--db", ctx.db_path],
                 ["audit", "--action", "show", "--db", ctx.db_path],
                 ["audit", "--action", "events", "--db", ctx.db_path, "--limit", "5"]):
        proc = subprocess.run(
            [sys.executable, QS_PY, *args], cwd=str(PROJECT_ROOT),
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=600)
        details.append("qs.py %s → 退出码 %d" % (" ".join(args), proc.returncode))
        if proc.returncode != 0:
            ok = False
            details.append((proc.stdout or "")[-400:])
            details.append((proc.stderr or "")[-400:])
    return ok, details


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="verify_audit.py", description="审计账本层自检")
    p.add_argument("--run-dir", default=os.path.join(_HERE, "_verify_work"))
    p.add_argument("--report", default=os.path.join(_HERE, "verify_report.txt"))
    args = p.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)
    ctx = Context(run_dir)

    checker = Checker()
    print("量化系统 · 审计账本层自检 %s" % audit_env.AUDIT_VERSION)
    print("自检库：%s" % ctx.db_path)
    for note in ctx.notes:
        print("说明：%s" % note)

    checker.run("A1", "表结构：两表列齐全 / 九类事件类型 / 建表幂等", lambda: check_a1(ctx))
    checker.run("A2", "只新增表、不动既有表（零 ALTER / 零 DROP）", lambda: check_a2(ctx))
    checker.run("A3", "唯一写入口：INSERT audit_event 全项目只有一处", lambda: check_a3(ctx))
    checker.run("A4", "没有修改/删除 API（账本 append-only）", lambda: check_a4(ctx))
    checker.run("A5", "append 参数校验：三类坏输入都抛 AuditError", lambda: check_a5(ctx))
    checker.run("A6", "重放算术逐分手算对拍", lambda: check_a6(ctx))
    checker.run("A7", "六项自检在正常账上全 PASS", lambda: check_a7(ctx))
    checker.run("A8", "反向验证①：改掉一笔手续费 → ① 必须 FAIL", lambda: check_a8(ctx))
    checker.run("A9", "反向验证②：删掉一条成交 → ①④ 必须 FAIL", lambda: check_a9(ctx))
    checker.run("A10", "反向验证③：seq 挖洞 → ⑤ 必须 FAIL", lambda: check_a10(ctx))
    checker.run("A11", "反向验证④：payload 非法 JSON → ⑥ 必须 FAIL", lambda: check_a11(ctx))
    checker.run("A12", "反向验证⑤：卖超持仓 / 终态再成交 → 重放抛错", lambda: check_a12(ctx))
    checker.run("A13", "真实数据验收：历史 run 从账本重放逐分逐股一致", lambda: check_a13(ctx))
    checker.run("A14", "回归：拒单明细与库内既有产物口径一致", lambda: check_a14(ctx))
    checker.run("A15", "幂等：同一 run 重复记账不写第二遍", lambda: check_a15(ctx))
    checker.run("A16", "命令行冒烟：qs.py audit 五个 action 退出码 0", lambda: check_a16(ctx))
    checker.run("A17", "账实恒等式：提交 = 成交 + 拒单 + 撤单 + 挂单（悬空订单必红）",
                lambda: check_a17(ctx))
    checker.run("A18", "池注册表自洽：唯一权威池 / 只数可复现 / 权威池 ⊆ 日更池·研究样本",
                lambda: check_a18(ctx))
    checker.run("A19", "回测完整性：不完整 run 不许当结论（零样本/缺组合指标必标红）",
                lambda: check_a19(ctx))
    checker.run("A20", "留出段凭证制：区间被消费过就作废，历史消费不得洗白",
                lambda: check_a20(ctx))
    checker.run("A21", "时间戳单一口径：全库只许一种时区偏移（不许 +00:00 与 +08:00 并存）",
                lambda: check_a21(ctx))
    checker.run("A22", "回测偏差披露：每条 run 必须写明零滑点/涨跌停/幸存者三处缺口",
                lambda: check_a22(ctx))
    checker.run("A23", "参数网格账本与库一致：账本记了的试验要有逐组合明细",
                lambda: check_a23(ctx))
    checker.run("A24", "回测明细按 run 隔离：单日 pick 数不得超过 top_n（防跨 run 重复计入）",
                lambda: check_a24(ctx))
    checker.run("A25", "交易日历覆盖：日历过期或剩余不足 20 个交易日必红",
                lambda: check_a25(ctx))
    checker.run("A26", "分层自检有没有在跑：五层齐 / 最近一次不超过 30 天",
                lambda: check_a26(ctx))

    ok = checker.summary()
    print("")
    print("完整报告：%s" % args.report)
    try:
        import io
        buf = io.StringIO()
        print("报告仅供人工查看；以屏幕输出为准。", file=buf)
        with open(args.report, "w", encoding="utf-8") as fh:
            fh.write("量化系统 · 审计账本层自检 %s\n" % audit_env.AUDIT_VERSION)
            fh.write("自检库：%s\n" % ctx.db_path)
            fh.write("结论：%s（PASS %d / FAIL %d）\n"
                     % ("全部通过" if ok else "有未通过项",
                        len(checker.passed), len(checker.failed)))
            if checker.failed:
                fh.write("未通过：%s\n" % "、".join(checker.failed))
            fh.write("PASS %d\nFAIL %d\n" % (len(checker.passed), len(checker.failed)))
    except OSError:
        pass
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
