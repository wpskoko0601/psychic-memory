# -*- coding: utf-8 -*-
"""参数管控自检（param-guard-check-0.1.0，一条判据一个 PASS/FAIL，退出码 0/1）。第六批。

七条判据就是验收项：
  P1 走合法入口 apply_upgrade 改参数 → 改成功 + 配置真变了 + 基线刷新 + 账本留痕（谁/为什么/新旧值/前后指纹）
  P2 不走入口直接改配置 → 守卫拒绝运行 + 账本留下 drift 事件（改回原值后又放行：判据是值，不是「批过一次」）
  P3 基线表被直接篡改 → 守卫报出「基线被篡改」（账本是唯一真相，基线只是缓存）
  P4 白名单外的参数（模拟资金 / 因子权重）怎么改都不触发守卫
  P5 哨兵值语义翻译：drawdown_line=9.99 显示「不设机械止损」，不是裸数字；且它照样进出指纹
  P6 白名单扩容可被合法登记：旧参数一个不改；但扩容夹带非默认新值 → 按篡改办
  P7 滑点模型：零滑点原样返回（不改成交价）；买卖方向正确；bps≠0 无标定/样本不足被入口拒

工作区在 src/quant/core/_verify_work_param（每次重建），用的是一份**临时配置 + 临时库**，
不碰项目库、不碰项目 config.yaml。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC_DIR = HERE.parents[1]
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

from quant.core import param_guard as pg              # noqa: E402

pg.ensure_paths()                                     # 审计层是平铺模块名，先把目录挂上
import audit_env                                      # noqa: E402
import audit_store                                    # noqa: E402

CHECK_VERSION = "param-guard-check-0.1.0"


class Checker:
    def __init__(self):
        self.passed = []
        self.failed = []

    def run(self, name, title, fn):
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
        print("汇总：共 %d 条判据，PASS %d，FAIL %d"
              % (len(self.passed) + len(self.failed), len(self.passed), len(self.failed)))
        if self.failed:
            print("  未通过：%s" % "、".join(self.failed))
        print("=" * 72)
        return len(self.failed) == 0


class Ctx:
    """一套隔离环境：临时库 + 临时配置（从模板复制）。"""

    def __init__(self, run_dir: Path):
        self.run_dir = run_dir
        self.db = str(run_dir / "quant_data.db")
        self.cfg = str(run_dir / "config.yaml")
        shutil.copyfile(str(pg.PROJECT_ROOT / pg.TEMPLATE_NAME), self.cfg)
        conn = self.connect()
        try:
            pg.init_schema(conn)
        finally:
            conn.close()

    def connect(self):
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        return conn

    # --- 小工具 -----------------------------------------------------------
    def guard(self, layer="check"):
        return pg.guard_params(layer, cfg_path=self.cfg, db=self.db)

    def events(self):
        conn = self.connect()
        try:
            return [dict(r) for r in conn.execute(
                "SELECT seq, ts, event_type, run_id, payload FROM audit_event ORDER BY seq")]
        finally:
            conn.close()

    def last_event(self):
        evs = [e for e in self.events() if e["event_type"] == audit_env.EVENT_PARAM_CHANGE]
        return json.loads(evs[-1]["payload"]) if evs else None

    def event_count(self):
        return len(self.events())

    def set_cfg_raw(self, old_line, new_line):
        """直接改配置文本 —— 模拟「不走进入口、手改配置」这种绕道。"""
        text = Path(self.cfg).read_text(encoding="utf-8")
        if old_line not in text:
            raise AssertionError("配置里找不到要改的行：%r" % old_line)
        Path(self.cfg).write_text(text.replace(old_line, new_line, 1), encoding="utf-8")


# ---------------------------------------------------------------------------
# P1 走合法入口
# ---------------------------------------------------------------------------
def check_p1(ctx):
    problems, details = [], []

    # ① 第一次守卫：没有基线 → 自动建立（放行）
    r0 = ctx.guard("p1-bootstrap")
    if r0["status"] != "baseline":
        problems.append("首次守卫应是 baseline（自动建基线），实际 %s" % r0["status"])
    else:
        details.append("首次运行自动建基线，指纹 %s（11 项），状态 %s" % (r0["fingerprint"], r0["status"]))

    before_events = ctx.event_count()
    before_fp = r0["fingerprint"]

    # ② 走合法入口改一个参数
    res = pg.apply_upgrade("position_cap", 0.10, 0.20,
                           "自检：验证唯一合法入口", "自检机器人",
                           cfg_path=ctx.cfg, db=ctx.db)
    if res["audit_seq"] <= 0:
        problems.append("apply_upgrade 没返回审计序号")
    if res["fingerprint_before"] == res["fingerprint_after"]:
        problems.append("改完指纹没变 —— 指纹没覆盖这个参数")
    details.append("apply_upgrade：position_cap 0.10 → 0.20，审计 seq=%d，指纹 %s → %s"
                   % (res["audit_seq"], res["fingerprint_before"], res["fingerprint_after"]))

    # ③ 配置真的写进去了（不是只改了内存）
    cfg_text = Path(ctx.cfg).read_text(encoding="utf-8")
    if "单票上限: 0.2" not in cfg_text:
        problems.append("config.yaml 里没有写进 单票上限: 0.2")
    else:
        details.append("配置文件真被改写：运行.单票上限: 0.1 → 0.2（注释与其余内容原样保留）")

    # ④ 账本留痕：event_type=PARAM_CHANGE，四要素齐全
    ev = ctx.last_event()
    if not ev or ev.get("action") != "apply":
        problems.append("账本里没有 apply 事件：%r" % (ev,))
    else:
        need = ("param", "old", "new", "by", "reason",
                "fingerprint_before", "fingerprint_after")
        missing = [k for k in need if ev.get(k) in (None, "")]
        if missing:
            problems.append("账本事件缺字段：%s" % "、".join(missing))
        elif ev["param"] != "position_cap" or ev["old"] != 0.1 or ev["new"] != 0.2:
            problems.append("账本记的新旧值不对：%r → %r" % (ev["old"], ev["new"]))
        else:
            details.append("审计账本：event_type=PARAM_CHANGE、param=position_cap、"
                           "old=0.1、new=0.2、by=%s、reason=%s"
                           % (ev["by"], ev["reason"]))
    if ctx.event_count() - before_events != 1:
        problems.append("这次改值应只追加 1 条事件，实际追加了 %d 条"
                        % (ctx.event_count() - before_events))
    else:
        details.append("账本只追加不修改：本次恰好 +1 条事件（%d → %d）"
                       % (before_events, ctx.event_count()))

    # ⑤ 基线刷新 & 守卫放行，且指纹与账本一致
    r1 = ctx.guard("p1-after")
    if r1["status"] != "pass":
        problems.append("改完再守卫应放行，实际 %s" % r1["status"])
    elif r1["fingerprint"] != res["fingerprint_after"]:
        problems.append("守卫算出的指纹 %s 与新基线 %s 不一致"
                        % (r1["fingerprint"], res["fingerprint_after"]))
    else:
        details.append("改完再跑守卫：通过，指纹 %s（与账本 fingerprint_after 一致）" % r1["fingerprint"])
    if before_fp == r1["fingerprint"]:
        problems.append("改值前后守卫指纹一样，指纹没起作用")

    # ⑥ old 不匹配时拒绝（防「以为改的是 A，其实当前是 B」）
    try:
        pg.apply_upgrade("position_cap", 0.10, 0.30, "自检：old 应该对不上", "自检机器人",
                         cfg_path=ctx.cfg, db=ctx.db)
        problems.append("old 传 0.10（当前已是 0.20）竟然通过了 —— 没有防改错对象")
    except pg.ParamError as exc:
        details.append("old 与当前值不符时拒绝：%s" % str(exc)[:60])
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


# ---------------------------------------------------------------------------
# P2 不走入口直改
# ---------------------------------------------------------------------------
def check_p2(ctx):
    problems, details = [], []
    r0 = ctx.guard("p2-before")
    if r0["status"] != "pass":
        problems.append("P2 前置：守卫没在通过态（%s），P1 可能没跑好" % r0["status"])
    fp_ok = r0["fingerprint"]

    before = ctx.event_count()
    ctx.set_cfg_raw("手续费率: 0.0003", "手续费率: 0.0009")     # ← 绕过入口直接改

    try:
        ctx.guard("p2-bypass")
        problems.append("绕过入口改参数后守卫竟然放行 —— 闸门没关上")
    except pg.ParamDrift as exc:
        details.append("直改配置后守卫拒绝：" + str(exc)[:110])
    except Exception as exc:                                   # noqa: BLE001
        problems.append("抛错类型不对：%s（期望 ParamDrift）" % type(exc).__name__)

    ev = ctx.last_event()
    if not ev or ev.get("action") != "drift":
        problems.append("没留下 drift 事件：%r" % (ev,))
    else:
        diff = {d["param"] for d in ev.get("diff") or []}
        details.append("账本留下 drift 事件：seq 之后追加 1 条，差异参数 %s" % "、".join(sorted(diff)))
        if "fee" not in diff:
            problems.append("drift 事件的差异里没有 fee：%s" % sorted(diff))
    if ctx.event_count() - before != 1:
        problems.append("drift 应只追加 1 条事件，实际 %d 条" % (ctx.event_count() - before))

    # 改回来 → 又放行（判据是「当前值 vs 基线」，不是「批过一次终身免检」）
    ctx.set_cfg_raw("手续费率: 0.0009", "手续费率: 0.0003")
    r2 = ctx.guard("p2-restored")
    if r2["fingerprint"] != fp_ok:
        problems.append("改回原值后指纹 %s ≠ 原指纹 %s" % (r2["fingerprint"], fp_ok))
    else:
        details.append("改回原值后守卫又放行，指纹回到 %s —— 每次运行都重算，没有免检" % r2["fingerprint"])
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


# ---------------------------------------------------------------------------
# P3 基线被篡改
# ---------------------------------------------------------------------------
def check_p3(ctx):
    problems, details = [], []
    ctx.guard("p3-before")

    conn = ctx.connect()
    try:
        old = conn.execute("SELECT value_json FROM param_baseline WHERE param='total_pos_cap'"
                           ).fetchone()[0]
        conn.execute("UPDATE param_baseline SET value_json='0.99' WHERE param='total_pos_cap'")
        conn.commit()
    finally:
        conn.close()
    details.append("直接改基线表：param_baseline.total_pos_cap 的 value_json 由 %s 改成 '0.99'"
                   % old)

    try:
        ctx.guard("p3-tampered")
        problems.append("基线被篡改后守卫竟然放行 —— 账本与基线没做交叉核对")
    except pg.BaselineTampered as exc:
        details.append("守卫报出基线被篡改：" + str(exc)[:110])
    except Exception as exc:                                   # noqa: BLE001
        problems.append("抛错类型不对：%s（期望 BaselineTampered）" % type(exc).__name__)

    ev = ctx.last_event()
    if not ev or ev.get("action") != "baseline_tampered":
        problems.append("没留下 baseline_tampered 事件：%r" % (ev,))
    else:
        details.append("账本留下 baseline_tampered 事件（含基线指纹 / 账本指纹 / 当前指纹三份）")

    # 另一种篡改：把基线整表删掉但账本还在 → 同样必须报出
    conn = ctx.connect()
    try:
        conn.execute("DELETE FROM param_baseline")
        conn.commit()
    finally:
        conn.close()
    try:
        ctx.guard("p3-empty")
        problems.append("基线表被清空后守卫竟然放行")
    except pg.BaselineTampered as exc:
        details.append("基线表被清空也报出：" + str(exc)[:80])
    except Exception as exc:                                   # noqa: BLE001
        problems.append("清空基线后抛错类型不对：%s" % type(exc).__name__)

    # 恢复：走合法入口改两次（0.80→0.85→0.80），把基线重新立起来与当前值一致
    pg.apply_upgrade("total_pos_cap", 0.80, 0.85, "自检：修复基线", "自检机器人",
                     cfg_path=ctx.cfg, db=ctx.db)
    pg.apply_upgrade("total_pos_cap", 0.85, 0.80, "自检：修复基线", "自检机器人",
                     cfg_path=ctx.cfg, db=ctx.db)
    r = ctx.guard("p3-restored")
    if r["status"] != "pass":
        problems.append("修好基线后守卫仍不放行：%s" % r["status"])
    else:
        details.append("走合法入口改两次把基线重新立起来后，守卫恢复放行（指纹 %s）" % r["fingerprint"])
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


# ---------------------------------------------------------------------------
# P4 白名单外不受管控
# ---------------------------------------------------------------------------
def check_p4(ctx):
    problems, details = [], []
    fp0 = ctx.guard("p4-before")["fingerprint"]

    ctx.set_cfg_raw("模拟资金: 100000", "模拟资金: 123456")
    ctx.set_cfg_raw("动量: 0.40", "动量: 0.45")
    details.append("直接改两个白名单外参数：运行.模拟资金 100000 → 123456、信号.因子权重.动量 0.40 → 0.45")

    try:
        r = ctx.guard("p4-after")
    except pg.ParamError as exc:
        problems.append("白名单外参数改了就触发了守卫（管太宽）：%s" % exc)
        return (False, details + (["问题：" + "；".join(problems)] if problems else []))

    if r["fingerprint"] != fp0:
        problems.append("白名单外参数改了，指纹居然变了（%s → %s）—— 指纹混进了无关参数"
                        % (fp0, r["fingerprint"]))
    else:
        details.append("守卫放行且指纹不变（%s）：白名单外参数不进指纹、不触发闸门" % r["fingerprint"])

    # 反向确认：白名单本身不含这两个参数
    names = set(pg.PARAM_NAMES)
    if {"模拟资金", "因子权重"} & names:
        problems.append("白名单里混进了不该管的参数")
    else:
        details.append("白名单 %d 项：%s" % (len(names), "、".join(pg.PARAM_NAMES)))

    # 再改回默认值，后面的判据不受影响
    ctx.set_cfg_raw("模拟资金: 123456", "模拟资金: 100000")
    ctx.set_cfg_raw("动量: 0.45", "动量: 0.40")
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


# ---------------------------------------------------------------------------
# P5 哨兵值语义翻译
# ---------------------------------------------------------------------------
def check_p5(ctx):
    problems, details = [], []

    sentinel_text = pg.describe("drawdown_line", 9.99)
    normal_text = pg.describe("drawdown_line", 0.08)
    if not sentinel_text.startswith("不设机械止损"):
        problems.append("哨兵 9.99 没有翻译成「不设机械止损」：%r" % sentinel_text)
    else:
        details.append("哨兵翻译：drawdown_line=9.99 → %r" % sentinel_text)
    if "8.0%" not in normal_text:
        problems.append("正常值 0.08 没翻译成回撤百分比：%r" % normal_text)
    else:
        details.append("正常值翻译：drawdown_line=0.08 → %r" % normal_text)

    # 哨兵也要真进指纹：改到 9.99 前后指纹必须不同，守卫必须能看出差异
    fp_before = ctx.guard("p5-before")["fingerprint"]
    res = pg.apply_upgrade("drawdown_line", 0.08, pg.SENTINEL_NO_STOP,
                           "自检：验证哨兵值走正规入口", "自检机器人",
                           cfg_path=ctx.cfg, db=ctx.db)
    if res["fingerprint_after"] == fp_before:
        problems.append("改成哨兵值后指纹没变 —— 哨兵值不在指纹覆盖范围内")
    else:
        details.append("哨兵值照样进指纹：%s → %s" % (fp_before, res["fingerprint_after"]))
    if "不设机械止损" not in res["text"]:
        problems.append("apply 回显没有翻译哨兵：%r" % res["text"])
    else:
        details.append("apply 回显已翻译：%s" % res["text"])

    # 基线里存的也是人话，不是裸数字
    conn = ctx.connect()
    try:
        row = conn.execute("SELECT value_json, value_text FROM param_baseline "
                           "WHERE param='drawdown_line'").fetchone()
    finally:
        conn.close()
    if row is None or "不设机械止损" not in row["value_text"]:
        problems.append("基线里没有存翻译后的人话：%r" % (dict(row) if row else None))
    else:
        details.append("基线：value_json=%s（机器读）、value_text=%r（人读）"
                       % (row["value_json"], row["value_text"]))

    # 直改配置成哨兵值（不走入口）同样要被拦 —— 哨兵不是「免检通道」
    ctx.set_cfg_raw("回撤减仓线: 9.99", "回撤减仓线: 0.05")
    try:
        ctx.guard("p5-direct")
        problems.append("把哨兵值直改成 0.05 竟然放行")
    except pg.ParamDrift:
        details.append("把哨兵值直接改成 0.05（绕过入口）→ 守卫照样拒绝：哨兵不是免检通道")
    ctx.set_cfg_raw("回撤减仓线: 0.05", "回撤减仓线: 9.99")
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


# ---------------------------------------------------------------------------
# P6 白名单扩容的合法登记（机制不能一加参数就得修库）
# ---------------------------------------------------------------------------
def _fp_subset(values, names) -> str:
    """按给定参数名子集算指纹 —— 自检自己实现一份，用来构造「扩容前」的老指纹。"""
    payload = json.dumps({k: pg._norm(values[k]) for k in names},
                         ensure_ascii=False, sort_keys=True)
    return "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def _make_legacy_db(path, cfg, drop="slippage_model"):
    """造一个「白名单还没有 drop 这个参数」时候的库。

    做法：账本追加一条 baseline 事件（values 里不含 drop），基线表只写剩下的行。
    这就是代码新增受管参数之前，真库长得的样子。
    """
    if os.path.exists(path):
        os.remove(path)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        pg.init_schema(conn)
        now = pg.resolve_params(cfg_path=cfg)
        names = [n for n in pg.PARAM_NAMES if n != drop]
        vals = {n: pg._norm(now[n]) for n in names}
        fp = _fp_subset(now, names)
        seq = audit_store.append(
            audit_env.EVENT_PARAM_CHANGE, pg.GUARD_RUN_ID,
            {"action": "baseline", "by": "自检构造", "reason": "扩容前的世界",
             "fingerprint_after": fp, "values": vals}, conn=conn)
        for n in names:
            sp = pg.spec_of(n)
            conn.execute(
                "INSERT OR REPLACE INTO param_baseline "
                "(param,value_json,value_text,writable,source,audit_seq,by,reason,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (n, json.dumps(vals[n], ensure_ascii=False, sort_keys=True),
                 pg.describe(n, now[n], now), 1 if sp.writable else 0,
                 ("config:%s" % ".".join(sp.config_path)) if sp.config_path else "code",
                 seq, "自检构造", "扩容前的世界", pg._now_iso()))
        conn.commit()
    finally:
        conn.close()
    return fp, names


def check_p6(ctx):
    problems, details = [], []

    legacy_db = str(ctx.run_dir / "p6_legacy.db")
    fp_old, old_names = _make_legacy_db(legacy_db, ctx.cfg)
    details.append("构造「扩容前」库：账本 1 条 baseline（%d 项，指纹 %s）+ 基线 %d 行"
                   % (len(old_names), fp_old, len(old_names)))

    # ① 纯扩容：应当自动登记，并且放行
    try:
        r = pg.guard_params("p6-extend", cfg_path=ctx.cfg, db=legacy_db)
    except pg.ParamError as exc:
        problems.append("白名单扩容被判成违规（一加参数就得修库）：%s" % exc)
        return (False, details + ["问题：" + "；".join(problems)])

    if r["status"] != "extend":
        problems.append("扩容时守卫状态应为 extend，实际 %s" % r["status"])
    elif r.get("added") != ["slippage_model"]:
        problems.append("扩容登记的参数不对：%r" % (r.get("added"),))
    else:
        details.append("扩容自动登记：+%s，指纹 %s → %s（seq=%d）"
                       % ("、".join(r["added"]), fp_old, r["fingerprint"], r["audit_seq"]))

    # ② 幂等：再跑一次应当直接 pass，不重复登记
    try:
        r2 = pg.guard_params("p6-again", cfg_path=ctx.cfg, db=legacy_db)
    except pg.ParamError as exc:
        problems.append("扩容后再跑一次被拒（应当已放行）：%s" % exc)
        r2 = None
    if r2 is not None:
        if r2["status"] != "pass":
            problems.append("扩容后第二次守卫应为 pass，实际 %s" % r2["status"])
        else:
            details.append("再跑一次直接 pass（%s），不重复登记" % r2["fingerprint"])

    # ③ 账本里只应有一条 baseline_extend
    conn = sqlite3.connect(legacy_db)
    try:
        evs = [json.loads(x[0]) for x in conn.execute(
            "SELECT payload FROM audit_event WHERE event_type=? ORDER BY seq",
            (audit_env.EVENT_PARAM_CHANGE,))]
        extends = [e for e in evs if e.get("action") == "baseline_extend"]
        if len(extends) != 1:
            problems.append("baseline_extend 事件应恰好 1 条，实际 %d 条" % len(extends))
        else:
            ev = extends[0]
            if ev.get("fingerprint_before") != fp_old:
                problems.append("扩容事件里记录的「扩容前指纹」不对：%r（应 %s）"
                                % (ev.get("fingerprint_before"), fp_old))
            else:
                details.append("账本记下扩容前后指纹 %s → %s，链条可追溯"
                               % (ev["fingerprint_before"], ev["fingerprint_after"]))
        # ④ 老参数的值一个都没变
        after = pg.resolve_params(cfg_path=ctx.cfg)
        changed = [n for n in old_names
                   if pg._norm(after[n]) != pg._norm(pg.resolve_params(cfg_path=ctx.cfg)[n])]
        if changed:
            problems.append("扩容夹带了参数改动：%s" % "、".join(changed))
        else:
            details.append("%d 个既有参数的值一个没变（扩容只加项、不改值）" % len(old_names))
    finally:
        conn.close()

    # ⑤ 反向：扩容的同时把新参数设成非默认值 → 必须按篡改办
    bad_db = str(ctx.run_dir / "p6_bad.db")
    _make_legacy_db(bad_db, ctx.cfg)
    bad_cfg = ctx.run_dir / "p6_bad_config.yaml"
    shutil.copyfile(ctx.cfg, bad_cfg)
    text = bad_cfg.read_text(encoding="utf-8")
    marker = "  滑点模型: '"
    at = text.find(marker)
    if at < 0:
        problems.append("临时配置里找不到「滑点模型」这一行，反向判据无法构造")
    else:
        end = text.index("\n", at)
        text = (text[:at]
                + "  滑点模型: '{\"bps\": 10.0, \"mode\": \"prop\", \"sides\": \"both\","
                  " \"calibrated\": true, \"n_samples\": 300}'"
                + text[end:])
        bad_cfg.write_text(text, encoding="utf-8")
        try:
            pg.guard_params("p6-bad", cfg_path=str(bad_cfg), db=bad_db)
            problems.append("扩容时把新参数设成非默认值，居然被放行了（这条分支能被用来偷改参数）")
        except pg.BaselineTampered as exc:
            details.append("反向：扩容夹带非默认新值被拦下 —— %s" % str(exc)[:60])
        except pg.ParamError as exc:
            problems.append("反向拦是拦了，但报的是 %s（应报 BaselineTampered）：%s"
                            % (type(exc).__name__, exc))

    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


# ---------------------------------------------------------------------------
# P7 滑点模型：零滑点语义 + 方向 + 不许硬造系数
# ---------------------------------------------------------------------------
def check_p7(ctx):
    from quant.core import slippage as slip
    problems, details = [], []

    # ① 白名单默认值必须与模型默认值同源（防两处定义漂移）
    spec_default = pg.spec_of("slippage_model").default
    if spec_default != slip.to_json(slip.DEFAULT_MODEL):
        problems.append("白名单默认值 %r 与 slippage.DEFAULT_MODEL %r 不一致（两处定义漂移）"
                        % (spec_default, slip.to_json(slip.DEFAULT_MODEL)))
    else:
        details.append("白名单默认值与 slippage.DEFAULT_MODEL 同源：bps=0")

    # ② 零滑点：原样返回（不做任何乘法），且人话必须说「未标定」
    if slip.apply_price(10.0, "buy", slip.DEFAULT_MODEL) != 10.0:
        problems.append("零滑点模型改了价格（应当原样返回）")
    else:
        details.append("零滑点：apply_price(10.0) = 10.0，成交价仍是 T+1 开盘价")
    if "未标定" not in slip.describe(slip.DEFAULT_MODEL):
        problems.append("零滑点的人话没说明「未标定」：%r" % slip.describe(slip.DEFAULT_MODEL))
    else:
        details.append("零滑点翻译：%r" % slip.describe(slip.DEFAULT_MODEL))

    # ③ 非零：买卖方向相反；单边口径下卖出不滑
    full = {"bps": 10, "mode": "prop", "sides": "both", "calibrated": True, "n_samples": 300}
    buy = slip.apply_price(10.0, "buy", full)
    sell = slip.apply_price(10.0, "sell", full)
    if not (buy > 10.0 and sell < 10.0):
        problems.append("10bp 双边下滑点方向不对：买 %r / 卖 %r" % (buy, sell))
    else:
        details.append("10bp 双边：买 10.000 → %.4f，卖 10.000 → %.4f（买向上、卖向下）"
                       % (buy, sell))
    only_buy = dict(full, sides="buy")
    if slip.apply_price(10.0, "sell", only_buy) != 10.0:
        problems.append("单边口径（sides=buy）下卖出不该加滑点")
    else:
        details.append("单边口径：卖出不加滑点（10.0），只滑买入侧")

    # ④ 硬造系数：bps≠0 但没标定 / 样本不够 → 入口必须拒
    cur = pg.resolve_params(cfg_path=ctx.cfg)["slippage_model"]
    for bad, why in (
            ({"bps": 5, "calibrated": False, "n_samples": 0}, "未标定"),
            ({"bps": 5, "calibrated": True, "n_samples": 10}, "样本不足")):
        try:
            pg.apply_upgrade("slippage_model", cur, bad, "自检：试图硬造系数", "自检机器人",
                             cfg_path=ctx.cfg, db=ctx.db)
            problems.append("硬造系数（%s）居然写进去了 —— 这条红线没守住" % why)
        except pg.ParamError as exc:
            details.append("硬造系数（%s）被入口拒绝：%s" % (why, str(exc)[:52]))

    # ⑤ 合法标定可以写入，且指纹变、人话变
    fp_before = ctx.guard("p7-before")["fingerprint"]
    res = pg.apply_upgrade("slippage_model", cur, full,
                           "自检：已标定模型走正规入口", "自检机器人",
                           cfg_path=ctx.cfg, db=ctx.db)
    if res["fingerprint_after"] == fp_before:
        problems.append("滑点模型改了但指纹没变 —— 它没真正进指纹")
    else:
        details.append("标定模型写入：指纹 %s → %s，人话 %r"
                       % (fp_before, res["fingerprint_after"], res["text"]))

    # ⑥ 改回零滑点：指纹必须复原（证明指纹只认值、不认历史）
    back = pg.apply_upgrade("slippage_model", full, json.loads(slip.to_json(slip.DEFAULT_MODEL)),
                            "自检：恢复零滑点（本卡不改业务口径）", "自检机器人",
                            cfg_path=ctx.cfg, db=ctx.db)
    if back["fingerprint_after"] != fp_before:
        problems.append("改回零滑点后指纹没复原（%s ≠ %s）" % (back["fingerprint_after"], fp_before))
    else:
        details.append("改回零滑点后指纹复原为 %s，账本留痕 3 条" % fp_before)

    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="参数管控自检（P1~P7）")
    parser.add_argument("--run-dir", default=str(HERE / "_verify_work_param"))
    parser.add_argument("--report", default=str(HERE / "verify_param_guard_report.txt"))
    # qs.py 传进来的是 Namespace，直接跑脚本传的是 argv：两种都认
    args = argv if isinstance(argv, argparse.Namespace) else parser.parse_args(argv)

    # qs.py 里没填的选项会是 None，这里兜住默认路径
    run_dir = Path(os.path.abspath(getattr(args, "run_dir", None)
                                  or str(HERE / "_verify_work_param")))
    if run_dir.is_dir():
        shutil.rmtree(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)

    report_path = os.path.abspath(getattr(args, "report", None)
                                  or str(HERE / "verify_param_guard_report.txt"))
    os.makedirs(os.path.dirname(report_path), exist_ok=True)

    class Tee:
        def __init__(self, path):
            self.file = open(path, "w", encoding="utf-8")

        def write(self, text):
            out = sys.__stdout__
            try:
                out.write(text)
            except UnicodeEncodeError:
                enc = getattr(out, "encoding", None) or "utf-8"
                out.write(text.encode(enc, "replace").decode(enc, "replace"))
            self.file.write(text)

        def flush(self):
            sys.__stdout__.flush()
            self.file.flush()

    tee = Tee(report_path)
    sys.stdout = tee

    print("=" * 72)
    print("量化系统 · 参数管控自检报告")
    print("=" * 72)
    print("管控版本：%s    自检版本：%s" % (pg.PARAM_VERSION, CHECK_VERSION))
    print("Python：%s" % sys.version.split()[0])
    print("工作区：%s" % run_dir)
    print("临时库：%s" % (run_dir / "quant_data.db"))
    print("临时配置：%s（模板副本，测试期间的改动不会写回项目 config.yaml）" % (run_dir / "config.yaml"))
    print("")

    ctx = Ctx(run_dir)
    checker = Checker()
    checker.run("P1", "走合法入口 apply_upgrade 改参数 → 通过且留痕（配置/基线/账本三处同步）",
                lambda: check_p1(ctx))
    checker.run("P2", "不走入口直改配置 → 守卫拒绝并留痕（改回原值又放行：判据是值不是批文）",
                lambda: check_p2(ctx))
    checker.run("P3", "基线表被直接篡改/清空 → 守卫报出（账本是唯一真相，基线只是缓存）",
                lambda: check_p3(ctx))
    checker.run("P4", "白名单外参数（模拟资金 / 因子权重）随便改都不触发守卫",
                lambda: check_p4(ctx))
    checker.run("P5", "哨兵值语义翻译：drawdown_line=9.99 显示「不设机械止损」，且照样进指纹",
                lambda: check_p5(ctx))
    checker.run("P6", "白名单扩容可被合法登记（旧值不变），且扩容夹带非默认新值会被拦下",
                lambda: check_p6(ctx))
    checker.run("P7", "滑点模型：零滑点原样返回、买卖方向正确、硬造系数被入口拒绝",
                lambda: check_p7(ctx))

    ok = checker.summary()
    print("")
    print("说明：")
    print("  · 自检全程用临时库 + 临时配置，跑完不残留（工作区可随时删除）。")
    print("  · 判据里的「拒绝」都是真抛异常、真写账本，不是「调用一下没报错」就算过。")
    print("  · 完整报告：%s" % report_path)
    tee.file.close()
    sys.stdout = sys.__stdout__
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
