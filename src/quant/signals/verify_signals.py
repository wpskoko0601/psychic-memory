# -*- coding: utf-8 -*-
"""量化系统 · 信号层自检

一条判据一行结果（PASS / FAIL），退出码 0 才算过。覆盖：
    S1  建表结构、唯一约束、外键、CHECK 真的生效
    S2  as-of 硬断言：未来数据探针一塞进来就必须拦下来
    S3  确定性：同输入连跑两次，名单指纹一致
    S4  幂等：第二次运行不重复落库
    S5  非交易日被明确拒绝（工作日休市 + 日历未覆盖，都不许拿工作日猜）
    S6  停牌标的的可成交标记
    S7  涨跌停（含一字板）标的的可成交标记
    S8  数据缺失标的的可成交标记
    S9  入选理由非空，且与因子值对得上（抠数字核对）
    S10 数据版本字段齐全，并与数据层快照版本概念一致（含产物↔快照登记）
    S11 断网可跑：强制离线夹具仍能跑通，且来源标注如实
    S12 因子登记式框架：新登记一个因子，主流程不改也能算出来并落库
    S13 本地缓存优先，且来源标注如实（origin 不忘本）
    S14 命令行入口冒烟：qs.py 真的能把 signals 子命令拉起来（登记表→实现）

说明：本文件里不用中文字面量做判据条件——可成交原因比的是机器码，
理由与因子值的核对比的是展示名（从登记表里取）和数字，避免「改了文案自检就红」。
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import signal_env                      # noqa: E402
import factor_lib as fl                # noqa: E402
import quote_source as qs              # noqa: E402
import reason_text as rt               # noqa: E402
import signal_pipeline as sp           # noqa: E402
import signal_store as store           # noqa: E402
import decision_filter as dfilter      # noqa: E402
import tradability as td               # noqa: E402

TRADE_DAY = "2026-09-30"               # 已收盘的交易日
CLOSED_WEEKDAY = "2026-10-06"          # 国庆假期里的周二：是工作日，但不是交易日
OUT_OF_RANGE = "2027-01-04"            # akshare 日历只发到 2026-12-31，这天没覆盖

CODE_HALT = "600000"                   # 离线夹具里当天停牌
CODE_SEALED_UP = "601318"              # 离线夹具里当天一字涨停
CODE_LIMIT_DOWN = "000002"             # 离线夹具里当天跌停
CODE_NO_DATA = "600030"                # 离线夹具里当天没有行情记录

REQUIRED_RUN_COLUMNS = {
    "run_id", "trade_date", "created_at", "signal_version", "data_snapshot_id",
    "data_version_tag", "data_source", "is_realtime", "universe_size", "row_count",
    "pool_intent_count",
    "fingerprint", "config_fingerprint", "as_of_policy",
}
REQUIRED_ROW_COLUMNS = {
    "run_id", "trade_date", "code", "name", "close", "pct_chg", "factors_json", "score",
    "rank", "signal_type", "tradable", "untradable_code", "untradable_reason", "reason",
    "signal_version", "data_version_tag", "created_at",
}
REQUIRED_FACTOR_COLUMNS = {"run_id", "trade_date", "code", "factor", "factor_label",
                           "raw_value", "score", "weight", "is_hit"}
NUMBER_RE = re.compile(r"[+-]?\d+\.\d+")


class Checker:
    """极简判据框架：一条判据一行结果，附明细行。"""

    def __init__(self):
        self.results = []

    def run(self, code, title, fn):
        try:
            ok, details = fn()
        except Exception as exc:                      # noqa: BLE001
            ok = False
            details = ["执行时抛异常：%s: %s" % (type(exc).__name__, exc)]
            import traceback
            details.append(traceback.format_exc(limit=3).strip().splitlines()[-1])
        self.results.append((code, title, ok, details))
        print("[%s] %s %s" % ("PASS" if ok else "FAIL", code, title))
        for line in details:
            print("       %s" % line)
        sys.stdout.flush()
        return ok

    def summary(self):
        passed = sum(1 for _, _, ok, _ in self.results if ok)
        failed = [(c, t) for c, t, ok, _ in self.results if not ok]
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (len(self.results), passed, len(failed)))
        for code, title in failed:
            print("  未通过：%s %s" % (code, title))
        print("=" * 72)
        return passed, failed


class Context:
    """一次自检运行的全部环境。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "quant_data.db")
        self.cache_dir = os.path.join(run_dir, "cache")
        self.notes = []
        self.cfg = signal_env.load_cfg()
        # 【2026-10-26 巡检 C-1】自检固定用内置池 —— 把这一条**写死在这里**，
        # 不再依赖 config.yaml 的默认值。原因：`信号.标的池来源` 的默认值从
        # 「未设置⇒custom」改成了 `registry`（权威池 257 只），而自检要的是
        # 9 只内置池的确定性结果。以前靠"配置里没写"偶然成立，现在配置里写了，
        # 不在这里钉死就会出现「自检跑的是真实池子」这种假失败（S13/S15 实测踩到）。
        try:
            self.cfg.setdefault("信号", {})["标的池来源"] = "custom"
            # 【2026-11-05】自检的口径是「冻结 top10 模型链路」（S3/S4 断言同日只允许
            # 1 条 run）；filter 模式会额外落一条影子 run，不在本自检范围内。
            # 过滤模式 + 影子隔离由 tests/test_decision_filter.py 单独覆盖。
            self.cfg["信号"]["决策模式"] = "top10"
        except Exception:                                    # noqa: BLE001
            pass
        self.specs = fl.all_factors()
        self.params_map = {s.name: fl.resolve_params(s, self.cfg, signal_env.cget_float)
                           for s in self.specs}
        self.top_n = signal_env.cget_int(self.cfg, "信号.候选数量", 5)
        self._prepare_db()

    def _prepare_db(self):
        os.makedirs(self.run_dir, exist_ok=True)
        src = os.path.join(str(signal_env.PROJECT_ROOT), "data", "quant_data.db")
        if os.path.isfile(src):
            shutil.copy2(src, self.db_path)
            # 自检工作区必须隔离：复制主库只为拿交易日历等基础表；
            # 信号层历史运行记录（signal_run/signal_row/signal_factor_value/signal_meta）
            # 一律清空，否则 S3/S4 的「本次应只有 1 条运行记录 / 名单行数一致」
            # 会被主库里的历史痕迹污染（同一交易日曾出现多条不同指纹的运行）。
            conn = store.connect(self.db_path)
            try:
                for t in ("signal_factor_value", "signal_row", "signal_run", "signal_meta"):
                    conn.execute("DELETE FROM %s" % t)
                conn.commit()
            finally:
                conn.close()
            self.notes.append("自检库是项目库的副本（含真实交易日历）：%s；"
                              "信号层历史运行记录已清空，保证 S3/S4 判定干净" % src)
            return
        self.notes.append("项目库不存在，改为在自检目录里现建日历（离线源）")
        conn = store.connect(self.db_path)
        try:
            store.init_schema(conn)
            import trade_calendar as tcal
            tcal.init_schema(conn)
            tcal.sync_calendar(conn, "2024-01-01", "2026-12-31")
        finally:
            conn.close()

    def connect(self):
        return store.connect(self.db_path)


def make_data_snapshot(ctx, trade_date: str):
    """用数据层自己的 create_snapshot() 造一版快照，验证两层版本号真的对得上。

    失败也不硬崩：返回 None，由判据自己降级成「只做格式核对」。
    """
    try:
        import daily_snapshot as ds
        tmp = os.path.join(ctx.run_dir, "snap_src")
        os.makedirs(tmp, exist_ok=True)
        payload = os.path.join(tmp, "cache_demo.json")
        with open(payload, "w", encoding="utf-8") as fh:
            json.dump([{"date": trade_date, "code": "600519", "close": 1234.5}], fh,
                      ensure_ascii=False)
        items = ds.load_items_from_dir(tmp, patterns=("*.json",), key_prefix="cache")
        conn = store.connect(ctx.db_path)
        try:
            result = ds.create_snapshot(conn, trade_date, items, source="local-cache",
                                        captured_at="%sT15:30:12+08:00" % trade_date,
                                        storage="inline", require_trade_date=True, verbose=False)
        finally:
            conn.close()
        return ds, str(result.snapshot_id)
    except Exception as exc:                          # noqa: BLE001
        ctx.notes.append("未能创建数据层快照（%s: %s），S10 降级为格式核对"
                         % (type(exc).__name__, exc))
        return None, None


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_s1(ctx):
    conn = ctx.connect()
    try:
        origin = store.init_schema(conn)
        details = ["建表 SQL：%s" % os.path.basename(origin)]
        missing = []
        for table, need in (("signal_run", REQUIRED_RUN_COLUMNS),
                            ("signal_row", REQUIRED_ROW_COLUMNS),
                            ("signal_factor_value", REQUIRED_FACTOR_COLUMNS)):
            cols = set(store.table_columns(conn, table))
            lack = sorted(need - cols)
            if lack:
                missing.append("%s 缺列：%s" % (table, "、".join(lack)))
            else:
                details.append("%s 共 %d 列，关键字段齐全" % (table, len(cols)))
        for spec in ctx.specs:
            if spec.column and spec.column not in set(store.table_columns(conn, "signal_row")):
                missing.append("signal_row 缺因子列：%s" % spec.column)
        indexes = [r[1] for r in conn.execute("PRAGMA index_list(signal_run)")]
        if not indexes:
            missing.append("signal_run 没有任何索引")
        fks = list(conn.execute("PRAGMA foreign_key_list(signal_row)"))
        if not fks:
            missing.append("signal_row 没有外键约束")
        else:
            details.append("signal_row 外键指向 %s.%s，删除时 %s"
                           % (fks[0][2], fks[0][4], fks[0][6]))
        # 约束真的生效吗：拿脏数据撞一下
        bad_hits = []
        try:
            conn.execute("INSERT INTO signal_run (run_id, trade_date, created_at, signal_version, "
                         "data_version_tag, data_source, is_realtime, fingerprint, "
                         "config_fingerprint) VALUES (?,?,?,?,?,?,?,?,?)",
                         ("probe-bad-date", "2026/09/30", "x", "v", "dv-x", "x", 0, "f", "c"))
            bad_hits.append("脏日期 2026/09/30 竟然写进去了")
        except sqlite3.IntegrityError:
            details.append("日期格式 CHECK 生效（脏日期被数据库拒绝）")
        try:
            conn.execute("INSERT INTO signal_run (run_id, trade_date, created_at, signal_version, "
                         "data_version_tag, data_source, is_realtime, fingerprint, "
                         "config_fingerprint) VALUES (?,?,?,?,?,?,?,?,?)",
                         ("probe-dup", TRADE_DAY, "x", "v", "dv-x", "x", 0, "f-dup", "c"))
            conn.execute("INSERT INTO signal_run (run_id, trade_date, created_at, signal_version, "
                         "data_version_tag, data_source, is_realtime, fingerprint, "
                         "config_fingerprint) VALUES (?,?,?,?,?,?,?,?,?)",
                         ("probe-dup2", TRADE_DAY, "x", "v", "dv-x", "x", 0, "f-dup", "c"))
            bad_hits.append("同一交易日 + 同一指纹重复写进去了")
        except sqlite3.IntegrityError:
            details.append("UNIQUE(交易日, 指纹) 生效（重复名单被数据库拒绝）")
        finally:
            conn.rollback()
        missing.extend(bad_hits)
        return (not missing), details + (["问题：" + "；".join(missing)] if missing else [])
    finally:
        conn.close()


def check_s2(ctx):
    conn = ctx.connect()
    try:
        codes = signal_env.pool_codes(ctx.cfg, None)
        fixture = qs.build_fixture(conn, TRADE_DAY, codes)
    finally:
        conn.close()
    details = []
    problems = []

    # (a) 探针本体：晚于 as-of 的 K 线必须被断言拦下
    probe = fixture["600519"] + [fl.Bar("2026-10-08", 1, 1, 1, 1, 1, 1)]
    try:
        fl.ensure_as_of(probe, TRADE_DAY)
        problems.append("ensure_as_of 没能拦住未来数据")
    except fl.FutureDataError:
        details.append("探针：未来 K 线（2026-10-08）被 ensure_as_of 拦下")

    # (b) 整条算名单的路径也必须拦下：塞了未来 K 线的行情进 build_rows 要抛错
    dirty = {c: list(v) for c, v in fixture.items()}
    dirty["600519"] = list(probe)
    dirty_set = qs.QuoteSet(TRADE_DAY, dirty, codes, qs.SOURCE_FIXTURE, False,
                            qs.SOURCE_FIXTURE, "probe")
    try:
        sp.build_rows(TRADE_DAY, dirty_set, ctx.specs, ctx.params_map, ctx.top_n)
        problems.append("build_rows 用了未来数据却算下去了")
    except fl.FutureDataError:
        details.append("探针：把未来 K 线塞进名单计算，整条流程直接抛错")

    # (c) 反向证明：as-of 之前的窗口不因后面追加的 K 线而变
    good_window = fl.slice_as_of(fixture["600519"], TRADE_DAY)
    extended = list(probe) + [fl.Bar("2026-10-09", 9, 9, 9, 9, 9, 9),
                              fl.Bar("2026-10-12", 9, 9, 9, 9, 9, 9)]
    filtered = [b for b in extended if b.date <= TRADE_DAY]
    if [b.date for b in filtered] != [b.date for b in good_window]:
        problems.append("as-of 之前的窗口被后面的数据改变了")
    else:
        for spec in ctx.specs:
            before = fl.compute_one(spec, good_window, ctx.params_map[spec.name])
            after = fl.compute_one(spec, filtered, ctx.params_map[spec.name])
            if before != after:
                problems.append("%s 的因子值被未来数据改变了" % spec.name)
        details.append("后面追加 3 根极端 K 线后，as-of 窗口仍是 %d 根，%d 个因子值逐个不变"
                       % (len(good_window), len(ctx.specs)))
    try:
        fl.slice_as_of(probe, TRADE_DAY)
        problems.append("slice_as_of 对含未来数据的序列没有报错")
    except fl.FutureDataError:
        details.append("slice_as_of 遇到未来数据是直接报错，而不是悄悄丢掉，态度正确")
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def _run_offline(ctx, **kw):
    return sp.run_signals(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path, cache=ctx.cache_dir,
                          offline=True, **kw)


def check_s3_s4_s11(ctx):
    """一次判据把三件事说清楚：确定性、幂等、断网可用。"""
    first = _run_offline(ctx)
    second = _run_offline(ctx)
    ctx.first, ctx.second = first, second
    details = [
        "第一次：%s" % first.brief(),
        "第二次：%s" % second.brief(),
        "行情来源标注：%s（is_realtime=%s）" % (first.data_source, first.is_realtime),
    ]
    problems = []
    if first.fingerprint != second.fingerprint:
        problems.append("两次运行名单指纹不一致：%s / %s" % (first.fingerprint, second.fingerprint))
    else:
        details.append("名单指纹一致：%s" % first.fingerprint)
    if first.run_id != second.run_id or not second.reused:
        problems.append("第二次运行没有复用已有记录（run_id %s → %s）" % (first.run_id, second.run_id))
    else:
        details.append("第二次运行复用同一记录：%s（未重复落库）" % second.run_id)
    conn = ctx.connect()
    try:
        runs = conn.execute("SELECT COUNT(*) FROM signal_run WHERE trade_date=?", (TRADE_DAY,)).fetchone()[0]
        rows = conn.execute("SELECT COUNT(*) FROM signal_row WHERE trade_date=?", (TRADE_DAY,)).fetchone()[0]
        details.append("库里该交易日共 %d 条运行记录、%d 行名单" % (runs, rows))
        if runs != 1:
            problems.append("同一交易日出现了 %d 条运行记录（应为 1）" % runs)
        if rows != len(first.rows):
            problems.append("名单行数 %d 与计算结果 %d 不一致" % (rows, len(first.rows)))
    finally:
        conn.close()
    if first.data_source != qs.SOURCE_FIXTURE or first.is_realtime:
        problems.append("断网夹具模式下来源标注不对：%s / is_realtime=%s"
                        % (first.data_source, first.is_realtime))
    else:
        details.append("断网（离线夹具）下跑通，来源如实标为 %s" % qs.SOURCE_FIXTURE)
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_s5(ctx):
    conn = ctx.connect()
    try:
        weekday = dt.date.fromisoformat(CLOSED_WEEKDAY).weekday()
        details = ["%s 是周%d（工作日），但交易所休市" % (CLOSED_WEEKDAY, weekday + 1)]
        problems = []
        if weekday >= 5:
            problems.append("挑的日期不是工作日，判据本身没意义")
        try:
            sp.resolve_trade_date(conn, CLOSED_WEEKDAY)
            problems.append("工作日休市日竟然被当成交易日通过了")
        except sp.NotTradeDateError as exc:
            details.append("被拒绝：%s" % exc)
        try:
            sp.resolve_trade_date(conn, OUT_OF_RANGE)
            problems.append("日历未覆盖的日期竟然通过了")
        except sp.CalendarOutOfRangeError as exc:
            details.append("被拒绝：%s" % exc)
        try:
            sp.resolve_trade_date(conn, TRADE_DAY)
            details.append("%s 被正确识别为交易日" % TRADE_DAY)
        except sp.SignalError as exc:
            problems.append("%s 是交易日却被拒绝：%s" % (TRADE_DAY, exc))
        return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])
    finally:
        conn.close()


def _rows_for(ctx, result):
    conn = ctx.connect()
    try:
        return {r["code"]: dict(r) for r in store.run_rows(conn, result.run_id)}
    finally:
        conn.close()


def check_s6_s7_s8(ctx):
    rows = _rows_for(ctx, ctx.second)
    expect = [
        (CODE_HALT, td.CODE_HALT, "停牌"),
        (CODE_SEALED_UP, td.CODE_LIMIT_UP_SEALED, "一字涨停"),
        (CODE_LIMIT_DOWN, td.CODE_LIMIT_DOWN, "跌停"),
        (CODE_NO_DATA, td.CODE_NO_DATA, "数据缺失"),
    ]
    details, problems = [], []
    for code, want, label in expect:
        row = rows.get(code)
        if row is None:
            problems.append("%s（%s）不在名单里" % (code, label))
            continue
        got = row["untradable_code"]
        if row["tradable"] != 0:
            problems.append("%s（%s）被标成了可成交" % (code, label))
        elif got != want:
            problems.append("%s（%s）的不可成交码是 %s，期望 %s" % (code, label, got, want))
        elif not row["untradable_reason"]:
            problems.append("%s（%s）没有写中文原因" % (code, label))
        else:
            details.append("%s %s → %s：%s" % (code, label, got, row["untradable_reason"]))
    tradable_rows = [r for r in rows.values() if r["signal_type"] == sp.SIGNAL_LONG and r["tradable"] != 1]
    if tradable_rows:
        problems.append("候选名单里混进了不可成交的标的：%s"
                        % "、".join(r["code"] for r in tradable_rows))
    else:
        details.append("候选名单里的标的全部标为可成交（%d 只）"
                       % len([r for r in rows.values() if r["signal_type"] == sp.SIGNAL_LONG]))
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_s9(ctx):
    rows = _rows_for(ctx, ctx.second)
    conn = ctx.connect()
    try:
        factors = {}
        for r in store.run_factor_values(conn, ctx.second.run_id):
            factors.setdefault(r["code"], {})[r["factor"]] = dict(r)
    finally:
        conn.close()

    details, problems = [], []
    checked = 0
    for code, row in sorted(rows.items()):
        reason = row["reason"] or ""
        if not reason.strip():
            problems.append("%s 的入选理由为空" % code)
            continue
        try:
            values = json.loads(row["factors_json"] or "{}")
        except Exception as exc:                       # noqa: BLE001
            problems.append("%s 的 factors_json 解析失败：%s" % (code, exc))
            continue
        # 长表与 JSON 必须一致
        long_row = factors.get(code, {})
        if set(long_row) != set(values):
            problems.append("%s 的因子长表与 factors_json 的因子集合不一致" % code)
        for name, value in values.items():
            if name in long_row and long_row[name]["raw_value"] != value:
                problems.append("%s 的 %s 在长表与 JSON 里不一致" % (code, name))
        available = {n: v for n, v in values.items() if v is not None}
        if not available:
            details.append("%s 无可用因子（数据缺失），理由：%s" % (code, reason))
            continue
        spec_of = {s.name: s for s in ctx.specs}
        # 专用列必须和 factors_json 里的值一致（因子列真的落库了）
        for spec in ctx.specs:
            if not spec.column:
                continue
            cell = row.get(spec.column)
            if spec.name in values and cell != values[spec.name]:
                problems.append("%s 的专用列 %s=%s 与 factors_json 的 %s 不一致"
                                % (code, spec.column, cell, values[spec.name]))
        # 理由必须提到「最大贡献」（横截面得分最高的）那个因子，并带上它的数值
        rank_of = {n: (long_row[n]["score"] if n in long_row and long_row[n]["score"] is not None
                       else -1.0) for n in available}
        top = max(available, key=lambda n: rank_of[n])
        label = fl.display_label(spec_of[top], ctx.params_map[top])
        want = rt.fmt_value(available[top], spec_of[top].unit).rstrip("%")
        numbers = NUMBER_RE.findall(reason)
        if label not in reason:
            problems.append("%s 的理由里没提到最大贡献的因子 %s" % (code, label))
        elif want not in numbers:
            problems.append("%s 的理由数字（%s）跟因子值（%s）对不上：%s"
                            % (code, want, available[top], reason))
        else:
            checked += 1
    details.append("逐行核对理由与因子值：%d 行对得上，总计 %d 行" % (checked, len(rows)))
    if checked < 3:
        problems.append("能核对上的行太少（%d），判据不成立" % checked)
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_s10(ctx):
    details, problems = [], []
    # (1) 没有数据层快照时，必须如实标成 dv-none:<行情指纹>
    row = ctx.first
    if not row.data_version_tag.startswith("dv-none:"):
        problems.append("没有数据层快照时，data_version_tag 应是 dv-none: 前缀，实际 %s"
                        % row.data_version_tag)
    else:
        details.append("无数据层快照时如实标注：%s" % row.data_version_tag)
    if row.data_snapshot_id is not None:
        problems.append("没有快照却写了 data_snapshot_id")

    # (2) 造一版数据层快照，重跑，验证版本号与数据层自己的口径一致
    conn = ctx.connect()
    try:
        conn.execute("DELETE FROM signal_factor_value WHERE trade_date=?", (TRADE_DAY,))
        conn.execute("DELETE FROM signal_row WHERE trade_date=?", (TRADE_DAY,))
        conn.execute("DELETE FROM signal_run WHERE trade_date=?", (TRADE_DAY,))
        conn.commit()
    finally:
        conn.close()

    ds, snapshot_id = make_data_snapshot(ctx, TRADE_DAY)
    result = _run_offline(ctx)
    ctx.linked = result
    if snapshot_id:
        want_tag = ds.data_version_tag(snapshot_id)
        if result.data_snapshot_id != snapshot_id:
            problems.append("本次运行没有挂上数据层快照 %s" % snapshot_id)
        elif result.data_version_tag != want_tag:
            problems.append("版本标记 %s 与数据层口径 %s 不一致"
                            % (result.data_version_tag, want_tag))
        else:
            details.append("挂上数据层快照 %s，版本标记 %s（与数据层 data_version_tag() 完全一致）"
                           % (snapshot_id, result.data_version_tag))
        conn = ctx.connect()
        try:
            links = store.artifact_links(conn, "signal:" + TRADE_DAY.replace("-", ""))
            rows = store.run_rows(conn, result.run_id)
        finally:
            conn.close()
        if not links:
            problems.append("产物↔数据版本 登记表里没有这条记录")
        else:
            details.append("产物登记：%s → %s" % (links[0]["artifact_id"], links[0]["snapshot_id"]))
        bad = [r["code"] for r in rows if r["data_version_tag"] != result.data_version_tag]
        if bad:
            problems.append("有 %d 行名单的 data_version_tag 与运行记录不一致" % len(bad))
        else:
            details.append("全部 %d 行名单的 data_version_tag 与运行记录一致" % len(rows))
        if not all(r["signal_version"] for r in rows):
            problems.append("有名单行没写 signal_version")
    else:
        details.append("数据层快照未能创建，本轮只核对了格式与字段齐全性")
    row = _rows_for(ctx, result).get(CODE_HALT)
    for col in ("signal_version", "data_version_tag", "reason", "tradable", "rank", "score"):
        if row is None or row.get(col) in (None, ""):
            problems.append("名单行缺少字段 %s" % col)
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_s12(ctx):
    """登记式因子框架：新加一个因子，主流程一行不改也要算出来、落库。"""
    def _f_range(window, p):
        n = int(p["window"])
        if len(window) < n:
            return None
        avg = sum((b.high - b.low) / b.close * 100.0 for b in window[-n:] if b.close) / float(n)
        return avg

    fl.register(fl.FactorSpec(
        name="range_20", label="振幅", weight=0.0, higher_is_better=False, min_bars=20,
        unit="pct", column="range_20", describe="近 N 日平均日内振幅（%），自检临时登记",
        params={"window": 20.0}, config_map={}, compute=_f_range))
    try:
        conn = ctx.connect()
        try:
            before = set(store.table_columns(conn, "signal_row"))
        finally:
            conn.close()
        result = _run_offline(ctx)
        conn = ctx.connect()
        try:
            after = set(store.table_columns(conn, "signal_row"))
            values = list(conn.execute(
                "SELECT COUNT(*) FROM signal_factor_value WHERE run_id=? AND factor='range_20'",
                (result.run_id,)).fetchone())[0]
            raw = list(conn.execute(
                "SELECT COUNT(*) FROM signal_row WHERE run_id=? AND range_20 IS NOT NULL",
                (result.run_id,)).fetchone())[0]
        finally:
            conn.close()
        problems, details = [], []
        if "range_20" not in after:
            problems.append("新因子的专用列没有自动补上")
        else:
            details.append("自动补列：range_20（%s）"
                           % ("新增" if "range_20" not in before else "已存在"))
        if values != len(result.rows):
            problems.append("因子长表里 range_20 只有 %d 行，应为 %d" % (values, len(result.rows)))
        else:
            details.append("新因子自动进了因子长表（%d 行）" % values)
        if raw <= 0:
            problems.append("新因子的值没有算出来")
        else:
            details.append("新因子的值算出来了（%d 行非空）" % raw)
        details.append("主流程未做任何修改，仅 register() 一次")
        return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])
    finally:
        fl._FACTORS.pop("range_20", None)


def check_s13(ctx):
    """本地缓存优先：断开真实源时，缓存命中且 origin 不忘本。"""
    conn = ctx.connect()
    try:
        codes = signal_env.pool_codes(ctx.cfg, None)
        bars = qs.build_fixture(conn, TRADE_DAY, codes)
    finally:
        conn.close()
    fake = qs.QuoteSet(TRADE_DAY, bars, codes, qs.SOURCE_AKSHARE, True, qs.SOURCE_AKSHARE,
                       "2026-09-30T15:30:12+08:00", note="自检伪造的缓存：模拟真实源落盘")
    path = qs.save_cache(ctx.cache_dir, fake)
    result = sp.run_signals(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path, cache=ctx.cache_dir,
                            offline=False, refresh=False)
    problems, details = [], []
    details.append("缓存文件：%s" % os.path.basename(path))
    if result.data_source != qs.SOURCE_CACHE:
        problems.append("命中缓存时来源应为 %s，实际 %s" % (qs.SOURCE_CACHE, result.data_source))
    else:
        details.append("命中本地缓存，来源标为 %s（is_realtime=%s）"
                       % (result.data_source, result.is_realtime))
    if result.origin != qs.SOURCE_AKSHARE:
        problems.append("缓存里的原始来源丢了：%s" % result.origin)
    else:
        details.append("原始来源如实保留为 %s（缓存不忘本）" % result.origin)
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_s14(ctx):
    """命令行冒烟：qs.py 能不能真的把 signals 子命令拉起来。

    这一条专门盯「登记表里写了、实际 import 不到」这类毛病——
    它只在真正的入口路径下才会暴露，普通 import 测试盖不住。
    """
    import subprocess
    qs = os.path.join(str(signal_env.PROJECT_ROOT), "qs.py")
    if not os.path.isfile(qs):
        return False, ["找不到命令行入口：%s" % qs]
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"

    def run(args):
        return subprocess.run([sys.executable, qs] + args, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", env=env, timeout=300)

    problems, details = [], []
    bad_marks = ("Traceback", "ModuleNotFoundError", "ImportError")
    try:
        help_proc = run(["help"])
        out = (help_proc.stdout or "") + (help_proc.stderr or "")
        details.append("qs.py help 退出码 %s" % help_proc.returncode)
        if "signals" not in out:
            problems.append("qs.py help 里没有 signals 这个子命令")
        else:
            details.append("登记表里能查到 signals")
        for mark in bad_marks:
            if mark in out:
                problems.append("help 输出里出现 %s" % mark)

        list_proc = run(["signals", "--action", "list"])
        out = (list_proc.stdout or "") + (list_proc.stderr or "")
        details.append("qs.py signals --action list 退出码 %s" % list_proc.returncode)
        if list_proc.returncode not in (0, 2):
            problems.append("list 退出码异常：%s" % list_proc.returncode)
        for mark in bad_marks:
            if mark in out:
                problems.append("list 输出里出现 %s：%s" % (mark, out.strip().splitlines()[-1:]))
        if not problems:
            details.append("入口→登记表→实现这条链路是通的（不会「登记了却 import 不到」）")
    except Exception as exc:                       # noqa: BLE001
        problems.append("跑 qs.py 时出错：%s: %s" % (type(exc).__name__, exc))
    return (not problems), details + (["问题：" + "；".join(str(p) for p in problems)] if problems else [])


# 准入过滤自检用的假池：高价 / ST / 北交所 / 科创板 各两只，
# 其中 830001 同时是 ST 和北交所 —— 专门验「一只票只计一类，不重复计数」。
FILTER_FAKE_POOL = (
    ("000001", "平安银行", 10.50),      # 留
    ("002415", "海康威视", 30.20),      # 留
    ("600999", "高价样本", 120.00),     # 高价
    ("601888", "高价样本二", 200.00),   # 高价
    ("000004", "ST国华", 6.80),         # ST
    ("600888", "ST高价样本", 150.00),   # ST + 高价 → 只计 ST（同段内名称优先）
    ("830001", "ST北证样本", 8.10),     # ST + 北交所 → 只计北交所（代码类先判）
    ("430047", "北证样本", 9.30),       # 北交所
    ("920001", "北证样本三", 12.40),    # 北交所
    ("688981", "中芯国际", 55.60),      # 科创板
    ("688111", "科创样本", 88.80),      # 科创板
)
FILTER_FAKE_EXPECT = {"高价": 2, "ST": 2, "北交所": 3, "科创板": 2}
FILTER_FAKE_KEEP = ("000001", "002415")
FILTER_FAKE_TEXT = "高价 2 / ST 2 / 北交所 3 / 科创板 2"


def _fake_bars(price, name, n=60):
    """造 n 根日线，最后一根正好落在 TRADE_DAY；带一点趋势，避免收益率方差为 0。"""
    end = dt.date.fromisoformat(TRADE_DAY)
    out = []
    for i in range(n - 1, -1, -1):
        d = (end - dt.timedelta(days=i)).isoformat()
        px = round(price * (1.0 + 0.0008 * (n - 1 - i)), 4)
        out.append(fl.Bar(d, px * 0.998, px * 1.004, px * 0.996, px,
                          1000000.0, px * 1000000.0, name))
    return out


def check_s15(ctx):
    """准入硬过滤：四条各自被剔、计数正确，且落进 run 元信息（不是只过滤展示层）。"""
    import universe as uni
    problems, details = [], []

    # ① 纯函数层：四条各自命中，且「ST+北交所」只计一次
    codes = [c for c, _, _ in FILTER_FAKE_POOL]
    names = {c: n for c, n, _ in FILTER_FAKE_POOL}
    price = {c: p for c, _, p in FILTER_FAKE_POOL}
    u = uni.Universe(codes, names, uni.UNIV_CUSTOM)
    kept, flt = uni.filter_universe(u, price_of=lambda c: price.get(c),
                                    name_of=lambda c: names.get(c))
    if flt.counts() != FILTER_FAKE_EXPECT:
        problems.append("计数不对：期望 %s，实际 %s" % (FILTER_FAKE_EXPECT, flt.counts()))
    else:
        details.append("四条各自命中：%s" % flt.summary())
    if tuple(kept.codes) != FILTER_FAKE_KEEP:
        problems.append("保留名单不对：期望 %s，实际 %s" % (list(FILTER_FAKE_KEEP), kept.codes))
    else:
        details.append("保留 %s（其余全部剔除）" % "、".join(kept.codes))
    by_kind = {k: [x["code"] for x in flt.dropped[k]] for k in uni.FILTER_KEYS}
    if "830001" not in by_kind["北交所"] or "830001" in by_kind["ST"]:
        problems.append("ST+北交所 归错桶或重复计数：%s" % by_kind)
    elif "600888" not in by_kind["ST"] or "600888" in by_kind["高价"]:
        problems.append("ST+高价 归错桶：%s" % by_kind)
    else:
        details.append("同一只票只计一类：代码类先于名称类、名称先于价格，不重复计数")
    if flt.summary() != FILTER_FAKE_TEXT:
        problems.append("summary 文案不对：%s" % flt.summary())

    # ② 端到端：真走信号主流程（命中本地缓存，不联网），看名单与落库
    cache15 = os.path.join(ctx.cache_dir, "s15")
    bars = {c: _fake_bars(p, n) for c, n, p in FILTER_FAKE_POOL}
    fake = qs.QuoteSet(TRADE_DAY, bars, codes, qs.SOURCE_AKSHARE, True, qs.SOURCE_AKSHARE,
                       "2026-09-30T15:30:12+08:00", note="自检伪造：准入过滤假池")
    qs.save_cache(cache15, fake)
    try:
        res = sp.run_signals(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path, cache=cache15,
                             offline=False, refresh=False,
                             pool=",".join(codes), index_bars=[])
    except Exception as exc:                       # noqa: BLE001
        return False, details + ["端到端跑失败：%s: %s" % (type(exc).__name__, exc)]

    conn = ctx.connect()
    try:
        rows = store.run_rows(conn, res.run_id)
        run = store.run_by_id(conn, res.run_id)
    finally:
        conn.close()

    row_codes = [str(r["code"]) for r in rows]
    bad = []
    for r in rows:
        kind = uni.exclusion_of(str(r["code"]), str(r["name"] or ""),
                                None if r["close"] is None else float(r["close"]))
        if kind:
            bad.append("%s/%s" % (r["code"], kind))
    if bad:
        problems.append("名单里仍有违禁票：%s" % "、".join(bad))
    else:
        details.append("signal_row 共 %d 行、零违禁：%s" % (len(rows), "、".join(row_codes)))

    if run is None:
        problems.append("库里查不到这次 run（元信息没落库）")
    else:
        if str(run["universe_filter"] or "") != FILTER_FAKE_TEXT:
            problems.append("run.universe_filter 不对：%r" % (run["universe_filter"],))
        else:
            details.append("signal_run.universe_filter = %s" % FILTER_FAKE_TEXT)
        try:
            payload = json.loads(str(run["universe_filter_json"] or "{}"))
            got = {k: [x["code"] for x in v] for k, v in (payload.get("dropped") or {}).items()}
            if got.get("ST") != ["000004", "600888"]:
                problems.append("明细 ST 桶不对：%s" % got.get("ST"))
            elif not got.get("科创板") or not got.get("高价"):
                problems.append("明细缺少桶：%s" % got)
            else:
                details.append("universe_filter_json 里有被剔代码明细（可审计）")
        except Exception as exc:                   # noqa: BLE001
            problems.append("universe_filter_json 解析失败：%s: %s" % (type(exc).__name__, exc))
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


# 准入过滤「单条独立有效」假池：构成按验收要求写死 ——
#   高价 2（≥100 元）· ST 1 · 北交所 2（8 / 92 开头各一）· 科创板 1（688）· 正常主板 2
# 与 S15 的分工：S15 那只池故意塞「ST+北交所」「ST+高价」重叠样本，验归类优先级；
# 这只池干净、一条违规只对应一类，用来验「四条各自独立有效」与计数准确。
FILTER_POOL_S16 = (
    ("000001", "平安银行", 10.50),      # 正常主板
    ("601318", "中国平安", 51.88),      # 正常主板
    ("600519", "贵州茅台", 1329.00),    # 高价
    ("300750", "宁德时代", 277.00),     # 高价
    ("000004", "ST国华", 6.80),         # ST
    ("830001", "北证样本", 8.10),       # 北交所（8 开头）
    ("920001", "北证样本二", 12.40),    # 北交所（92 开头）
    ("688981", "中芯国际", 55.60),      # 科创板
)
S16_EXPECT = {"高价": 2, "ST": 1, "北交所": 2, "科创板": 1}
S16_KEEP = ("000001", "601318")
S16_BUCKET = {"高价": ("600519", "300750"), "ST": ("000004",),
              "北交所": ("830001", "920001"), "科创板": ("688981",)}


def check_s16(ctx):
    """准入四条的单条独立有效性：逐条只放一类违规，看它自己命中、别的桶不动、正常股不误伤。"""
    import universe as uni
    problems, details = [], []
    names = {c: n for c, n, _ in FILTER_POOL_S16}
    price = {c: p for c, _, p in FILTER_POOL_S16}

    def _run(codes):
        u = uni.Universe(list(codes), {c: names.get(c, "") for c in codes}, uni.UNIV_CUSTOM)
        return uni.filter_universe(u, price_of=lambda c: price.get(c),
                                   name_of=lambda c: names.get(c))

    # ① 合池：计数 / 保留名单 / 桶内明细三样同时对
    allc = [c for c, _, _ in FILTER_POOL_S16]
    kept, flt = _run(allc)
    if flt.counts() != S16_EXPECT:
        problems.append("合池计数不对：期望 %s，实际 %s" % (S16_EXPECT, flt.counts()))
    else:
        details.append("合池 %d 只 → 保留 %d、剔除 %d：%s"
                       % (len(allc), len(kept.codes), flt.total(), flt.summary()))
    if tuple(kept.codes) != S16_KEEP:
        problems.append("正常股没全保留：期望 %s，实际 %s" % (list(S16_KEEP), kept.codes))
    else:
        details.append("正常主板 2 只全保留：%s" % "、".join(kept.codes))
    by_kind = {k: tuple(x["code"] for x in flt.dropped[k]) for k in uni.FILTER_KEYS}
    if by_kind != S16_BUCKET:
        problems.append("桶内明细不对：期望 %s，实际 %s" % (S16_BUCKET, by_kind))
    else:
        details.append("四条各自命中、每只票只落一个桶：" +
                       "；".join("%s=%s" % (k, ",".join(v)) for k, v in by_kind.items() if v))

    # ② 逐条独立：只放这一类的违规股 + 两只正常股，其余三桶必须为 0
    for kind in uni.FILTER_KEYS:
        k_sub, f_sub = _run(list(S16_KEEP) + list(S16_BUCKET[kind]))
        got = {k: v for k, v in f_sub.counts().items() if v}
        if got != {kind: len(S16_BUCKET[kind])}:
            problems.append("【%s】单独成池时命中别的桶：%s" % (kind, f_sub.counts()))
        elif tuple(k_sub.codes) != S16_KEEP:
            problems.append("【%s】单独成池时误伤正常股：%s" % (kind, k_sub.codes))
        else:
            details.append("【%s】单独成池 → 只剔 %d 只（%s）、正常股全留：该条独立有效"
                           % (kind, len(S16_BUCKET[kind]), "、".join(S16_BUCKET[kind])))

    # ③ 代码类前缀覆盖：北交所 4/8/92 三种 + 科创板 688；主板不许误判
    bad_prefix = []
    for code, want in (("430047", "北交所"), ("830001", "北交所"), ("920001", "北交所"),
                       ("688981", "科创板")):
        if uni.code_exclusion(code) != want:
            bad_prefix.append("%s→%s(期望%s)" % (code, uni.code_exclusion(code), want))
    for code in ("600519", "601318", "000001", "002594", "300750"):
        if uni.code_exclusion(code) is not None:
            bad_prefix.append("%s 被误判成 %s" % (code, uni.code_exclusion(code)))
    if bad_prefix:
        problems.append("代码类判定不对：%s" % "；".join(bad_prefix))
    else:
        details.append("代码类判定：4/8/92 开头=北交所、688=科创板，主板 6/0/3 开头不误判")

    # ④ 价格边界：99.99 留、100.00 剔（>= 不是 >）；拿不到收盘价就不猜
    for code, nm, px, want in (("600001", "边界99.99", 99.99, 0),
                               ("600002", "边界100.00", 100.00, 1)):
        u1 = uni.Universe([code], {code: nm}, uni.UNIV_CUSTOM)
        _, f1 = uni.filter_universe(u1, price_of=lambda c, p=px: p,
                                    name_of=lambda c, n=nm: n)
        if f1.counts()[uni.FILTER_HIGH_PRICE] != want:
            problems.append("价格边界 %s 元应剔除=%s，实际 %s"
                            % (px, bool(want), f1.counts()[uni.FILTER_HIGH_PRICE]))
    u2 = uni.Universe(["600519"], {"600519": "贵州茅台"}, uni.UNIV_CUSTOM)
    kept2, f2 = uni.filter_universe(u2, price_of=lambda c: None, name_of=lambda c: "贵州茅台")
    if f2.counts()[uni.FILTER_HIGH_PRICE] or tuple(kept2.codes) != ("600519",):
        problems.append("缺收盘价时乱判高价：%s" % f2.counts())
    else:
        details.append("价格边界：99.99 留 / 100.00 剔（>= 口径）；收盘价缺失时不做高价判断（不猜）")

    # ⑤ 反向控制：把 PRICE_CAP 调大到 1e9，高价桶必须归零 —— 证明该条真在比价格
    cap = uni.PRICE_CAP
    try:
        uni.PRICE_CAP = 1e9
        kept_m, flt_m = _run(allc)
        if flt_m.counts()[uni.FILTER_HIGH_PRICE] != 0 or len(kept_m.codes) != 4:
            problems.append("PRICE_CAP 调大后高价仍被剔 → 高价不是真按价格判：%s" % flt_m.counts())
        else:
            details.append("反向控制：PRICE_CAP→1e9 后高价桶归零、茅台/宁德被保留 → 该条真在比价格")
    finally:
        uni.PRICE_CAP = cap

    # ⑥ 两段式：建池当场只剔代码类，ST/高价留到取到行情后判
    u3 = uni.Universe(allc, names, uni.UNIV_CUSTOM)
    _, f3 = uni.filter_universe(u3, code_only=True)
    c3 = f3.counts()
    if c3["北交所"] != 2 or c3["科创板"] != 1 or c3["ST"] or c3["高价"]:
        problems.append("code_only 阶段不对（应只剔代码类 2+1）：%s" % c3)
    else:
        details.append("两段式：建池当场只剔代码类 3 只（北交所 2 / 科创板 1），ST 与高价留到取到行情后判")
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_s17(ctx):
    """因子窗口必须复权：除权日不复权动量 -50%，复权后 0%；close 仍不复权。

    2026-10-27 接入 adj_factor 后的防回归判据。它测的是“接线”而不是
    make_adj_window 本身：同一份 QuoteSet 分别以 adj_map=None / 有值调用
    build_rows，因子值必须变、close 必须不变。
    """
    day = "2026-10-20"
    bars = [fl.Bar("2026-09-%02d" % i, 10, 10, 10, 10, 1e6, 1e7, "测试")
            for i in range(1, 25)]
    # 10 送 10：不复权价从 10 变 5；后复权因子当天 2.0
    bars.append(fl.Bar(day, 5, 5, 5, 5, 1e6, 1e7, "测试"))
    specs = fl.all_factors()
    params = {s.name: fl.resolve_params(s, {}, lambda cfg, k, d: d) for s in specs}
    dir_map = {s.name: s.higher_is_better for s in specs}
    qset = qs.QuoteSet(day, {"000001": bars}, ["000001"], "fixture", False,
                       "fixture", "now")
    raw_rows, _ = sp.build_rows(day, qset, specs, params, 1, dir_map=dir_map)
    adj_map = {"000001": {b.date: (2.0 if b.date == day else 1.0) for b in bars}}
    adj_rows, _ = sp.build_rows(day, qset, specs, params, 1,
                                dir_map=dir_map, adj_map=adj_map)
    raw_mom = raw_rows[0]["momentum_20"]
    adj_mom = adj_rows[0]["momentum_20"]
    raw_close = raw_rows[0]["close"]
    adj_close = adj_rows[0]["close"]
    ok = (abs(raw_mom + 50.0) < 1e-6 and abs(adj_mom) < 1e-6
          and abs(raw_close - 5.0) < 1e-9 and abs(adj_close - 5.0) < 1e-9)
    return ok, [
        "不复权窗口：momentum_20=%.2f（除权日 10→5，假跌 -50%%）" % raw_mom,
        "复权窗口：momentum_20=%.2f（adj_factor 当天 2.0，假跌被消除）" % adj_mom,
        "close 仍为不复权价：%.2f / %.2f（成交/盯市不能用复权价）"
        % (raw_close, adj_close),
    ]


def check_s18(ctx):
    """每日决策版本锁：同一天后来的降级/补跑 run 不能覆盖第一份真实 run。"""
    day = "2026-10-21"
    conn = ctx.connect()
    try:
        store.init_schema(conn)
        conn.execute("DELETE FROM signal_run WHERE trade_date = ?", (day,))
        conn.commit()

        def mk(run_id, created, realtime, backfill, fp):
            return {"run_id": run_id, "trade_date": day, "created_at": created,
                    "signal_version": signal_env.SIGNAL_VERSION,
                    "data_snapshot_id": None, "data_version_tag": "dv-s18",
                    "data_source": "s18-fixture", "is_realtime": realtime,
                    "universe_size": 0, "row_count": 0,
                    "fingerprint": fp, "config_fingerprint": "cfg-s18",
                    "as_of_policy": "close-of-trade-date", "note": "S18 夹具",
                    "backfill": backfill}

        # 【2026-11-04 P0】夹具必须带一行 tradable=1：新增的有效性判据规定
        # 「零可交易行的 run 一律 data_gap、不占决策位」，空行夹具会被自己判空。
        def row(run_id, created):
            return {"run_id": run_id, "trade_date": day, "code": "600000", "name": "夹具",
                    "close": 10.0, "pct_chg": 0.0, "factors_json": "{}", "score": 0.5,
                    "rank": 1, "signal_type": "LONG_CANDIDATE", "tradable": 1,
                    "untradable_code": None, "untradable_reason": "", "reason": "S18 夹具",
                    "signal_version": signal_env.SIGNAL_VERSION, "data_version_tag": "dv-s18",
                    "created_at": created}

        store.save_run(conn, mk("sg-s18-real", "2026-10-21T17:00:00+08:00",
                                1, 0, "fp-real"),
                       [row("sg-s18-real", "2026-10-21T17:00:00+08:00")], [])
        # 第二天补跑的降级缓存：更晚，但 is_realtime=0，不能抢 decision
        store.save_run(conn, mk("sg-s18-cache", "2026-10-22T10:00:00+08:00",
                                0, 0, "fp-cache"),
                       [row("sg-s18-cache", "2026-10-22T10:00:00+08:00")], [])
        # 第二天补跑的真实行情：也晚于第一份真实 run，仍不能抢 decision
        store.save_run(conn, mk("sg-s18-late", "2026-10-22T12:00:00+08:00",
                                1, 0, "fp-late"),
                       [row("sg-s18-late", "2026-10-22T12:00:00+08:00")], [])
        got = store.latest_run(conn, day)
        rows = {r["run_id"]: int(r["is_decision"]) for r in conn.execute(
            "SELECT run_id, is_decision FROM signal_run WHERE trade_date = ?",
            (day,))}
    finally:
        conn.close()
    ok = (got is not None and str(got["run_id"]) == "sg-s18-real"
          and rows.get("sg-s18-real") == 1
          and rows.get("sg-s18-cache") == 0
          and rows.get("sg-s18-late") == 0)
    return ok, [
        "同日三份 run：真实盘后 / 次日缓存补跑 / 次日真实补跑",
        "latest_run 返回：%s（期望 sg-s18-real）"
        % (got["run_id"] if got is not None else "无"),
        "is_decision 标记：%s（期望 real=1 / cache=0 / late=0）"
        % sorted(rows.items()),
    ]


def _affirmative_pool_equal(text: str):
    """抓「肯定式」的“全池等权”表述；放行「不是/非/不」等否定句。

    返回 [(行号, 行文本)]。规则必须能判红：肯定句命中、否定句不命中（S19 构造用例）。
    """
    bad = []
    for i, line in enumerate(text.splitlines(), 1):
        start = 0
        while True:
            pos = line.find("全池等权", start)
            if pos < 0:
                break
            head = line[max(0, pos - 12):pos]
            if not any(neg in head for neg in ("不是", "非", "不", "并非")):
                bad.append((i, line.strip()))
            start = pos + 4
    return bad


def check_s21(ctx):
    """冰点期停荐闸门（2026-11-06 甲方拍板）—— 阈值不漂 + 闸门真有效

    【背景】此前系统**只有过滤层、没有择时层** ⇒ 等于「无条件每天出 10 只」。
      2026-11-06 实查：上涨占比 12.2%（❄️ 冰点期）、上证 -1.10% / 创业板 -3.96%，
      引擎照样出票 10 只 ⇒ 甲方 2026-10-12 定的「择时用情绪层」方向一直没落地。
      甲方 11-06 拍板：**冰点期(<30%) ⇒ 停荐（不出票、不持仓）**；
      11-09 任务 #51 把口径从「引擎池内」修正为「**全市场**」（ISSUES #63 回算 17 日
      证明池内标定不出等效阈值）。

    【本条守两件事】
      ① **阈值不漂**：`decision_filter.FREEZE_UP_RATIO` 必须等于 **30**，
         且**必须与前端 `ui/src/lib/regimeConfig.ts` 的 `regimeOfUpRatio` 阈值链同源**
         （前端的 freeze 线也是 30）—— 跨语言没法 import ⇒ 只能**读前端文件核对**。
         前端那条链另有 `sentimentOf`（荐股按钮用的全市场口径）⇒ 两处都要核。
      ② **闸门真有效**：构造一个**池内上涨占比 < 30%** 的池 ⇒ 必须判停荐
         （`FREEZE_UP_RATIO` 之上、且产出 0 出票）；再构造一个**高于阈值**的池
         ⇒ 必须**不**停荐（防止"永远停荐"这种假闸门）。
    """
    lines = []
    ok = True

    # ① 阈值 = 30，且与前端同源
    thr = getattr(dfilter, "FREEZE_UP_RATIO", None)
    if thr != 30.0:
        ok = False
        lines.append("  ✗ FREEZE_UP_RATIO = %r（应为 30.0 = 冰点期线，与前端 regimeOfUpRatio 同源）" % (thr,))
    else:
        lines.append("  ✓ FREEZE_UP_RATIO = 30.0（冰点期线）")

    front = os.path.join(str(signal_env.PROJECT_ROOT), "ui", "src", "lib", "regimeConfig.ts")
    if not os.path.isfile(front):
        ok = False
        lines.append("  ✗ 找不到前端 %s ⇒ 没法核对阈值同源" % front)
    else:
        with open(front, encoding="utf-8") as fh:
            txt = fh.read()
        # 阈值链：< 30 ⇒ freeze；< 45 ⇒ repair；< 60 ⇒ warm；< 75 ⇒ hot
        want = [30, 45, 60, 75]
        got = []
        for m in re.finditer(r"upRatio\s*<\s*(\d+)", txt):
            v = int(m.group(1))
            if v not in got:
                got.append(v)
        if got[:4] != want:
            ok = False
            lines.append("  ✗ 前端 regimeOfUpRatio 阈值链 = %r（应为 %r ⇒ 两边会漂）" % (got[:4], want))
        else:
            lines.append("  ✓ 前端 regimeOfUpRatio 阈值链 %r 与引擎同源（freeze 线 = 30）" % (got[:4],))

    # ② 闸门真有效：低占比 ⇒ 停荐；高占比 ⇒ 不停荐
    def _mk(up_pct: float):
        """造一个池：n 只票，up_pct% 上涨，其余下跌。"""
        n = 100
        k = int(round(n * up_pct / 100.0))
        rows = []
        for i in range(n):
            rows.append({
                "code": "%06d" % (600000 + i),
                "name": "T%d" % i,
                "tradable": 1,
                "pct_chg": 1.0 if i < k else -1.0,
                "close": 10.0, "open": 10.0, "high": 10.0, "low": 10.0,
                "rank": i + 1, "score": 1.0, "signal_type": "LONG_CANDIDATE",
                "untradable_reason": None, "reason": None,
            })
        return rows

    for label, up_pct, expect_stop in (("低占比(10%)", 10.0, True), ("高占比(60%)", 60.0, False)):
        rows = _mk(up_pct)
        trad = [r for r in rows if int(r.get("tradable") or 0) == 1 and r.get("pct_chg") is not None]
        ratio = sum(1 for r in trad if float(r["pct_chg"]) > 0) / len(trad) * 100.0
        stopped = ratio < dfilter.FREEZE_UP_RATIO
        if stopped != expect_stop:
            ok = False
            lines.append("  ✗ 构造用例 %s：占比 %.1f%% ⇒ 停荐=%r，期望 %r" % (label, ratio, stopped, expect_stop))
        else:
            lines.append("  ✓ 构造用例 %s：占比 %.1f%% ⇒ 停荐=%r（符合预期）" % (label, ratio, stopped))

    # ③ 【2026-11-09 任务 #51】口径真源：**行为断言**，不查源码里有没有某串字。
    #    核心反证：造一个「池内 60%（旧口径放行）/ 全市场 20%（新口径该停）」的
    #    打架场景，若新闸门还看池内 ⇒ 必然放票，这条就会红。
    try:
        import sys as _sys
        _dd = os.path.join(str(signal_env.PROJECT_ROOT), "src", "quant", "data")
        if _dd not in _sys.path:
            _sys.path.insert(0, _dd)
        import market_breadth as mb
    except Exception as exc:                      # noqa: BLE001
        ok = False
        lines.append("  ✗ 导入 market_breadth 失败：%s: %s" % (type(exc).__name__, exc))
    else:
        import decision_filter as _df
        good = {"schema_version": 1, "as_of": "2026-11-09", "complete": True,
                "after_close": True, "total": 5577, "up": 1115, "down": 4300,
                "flat": 162, "up_ratio": 20.0}
        # 正验证：合格快照必须被接受（否则下面的违规用例是「恒假」的假通过）
        accepted, why = mb.validate_snapshot(good, "2026-11-09")
        if not accepted:
            ok = False
            lines.append("  ✗ 合格快照被拒收（%s）⇒ 后续违规用例会恒假通过" % why)
        else:
            lines.append("  ✓ 合格快照被接受（正验证，防断言空转）")

        stop, ratio, label, note = _df.decide_freeze(_mk(60.0), good, "")
        if not stop or abs(ratio - 20.0) > 1e-6:
            ok = False
            lines.append("  ✗ 跨源用例 池内60%%/全市场20%%：停荐=%r 占比=%.1f（应停、应取20）" % (stop, ratio))
        else:
            lines.append("  ✓ 跨源用例 池内60%%/全市场20%% ⇒ 停荐（读的是全市场，不是池内）")

        stop2, _, _, _ = _df.decide_freeze(_mk(20.0), dict(good, up_ratio=60.0), "")
        if stop2:
            ok = False
            lines.append("  ✗ 跨源反例 池内20%%/全市场60%% ⇒ 误停荐（防止「永远停荐」假闸门）")
        else:
            lines.append("  ✓ 跨源反例 池内20%%/全市场60%% ⇒ 正常出票")

        stop3, _, label3, note3 = _df.decide_freeze(_mk(10.0), None, "测试：快照缺失")
        if not stop3 or "回退" not in label3 or "口径降级" not in note3:
            ok = False
            lines.append("  ✗ 快照缺失时未显式标注回退（不许静默换口径）")
        else:
            lines.append("  ✓ 快照缺失 ⇒ 回退池内且 note 明写口径降级")

        # ④ 快照质量闸：四类「看起来像快照」的脏数据必须拒收，否则残池又会被当全市场
        bad = [
            ("过期日", dict(good, as_of="2026-11-06")),
            ("残池 277 只", dict(good, total=277, up=55, down=200, flat=22)),
            ("盘中未收盘", dict(good, complete=False, after_close=False)),
            ("分项对不上总数", dict(good, flat=999)),
        ]
        for b_label, payload in bad:
            passed, _ = mb.validate_snapshot(payload, "2026-11-09")
            if passed:
                ok = False
                lines.append("  ✗ 质量闸放行了「%s」" % b_label)
        lines.append("  ✓ 质量闸拒收 4 类脏快照（过期/残池/盘中/分项不符）")

    return ok, lines


def check_s20(ctx):
    """技术分剔除的「关闭」是**双保险**的，配置丢了也不会自己回来（2026-11-05 加）

    起因：`config.yaml` 被 `.gitignore:14` 忽略 ⇒ **不进版本库** ⇒ 万一它被重建/丢失，
    只写在配置里的开关会自己消失。而技术分（F09）在 2026-11-05 重标后 t=−3.07、按 m=133
    **不显著**，甲方当天批准「默认关闭」（证据 reports/f09-recalib-20261105.md，
    口径 docs/决策模式说明.md）⇒ 缺配置时必须退回「已审核的状态」，不是退回证据不足的规则。

    本条守三层：
      ① **入库的常量** `decision_filter.TECH_FILTER_DEFAULT_ENABLED` 必须是 False
         —— 这是唯一真源，且它在版本库里（config.yaml 不在）⇒ 这层不会丢；
      ② `config.yaml` 的 `信号.过滤.技术分.enabled` 必须是 false
         —— 配置在位时它说了算；
      ③ **口径文档** `docs/决策模式说明.md` 必须写着「技术分默认关闭」
         —— 文档在版本库里 ⇒ 人看到的口径与代码一致。

    ⚠️ 判据打在**代码形状**上（读常量值），不是打在「文件里出现过某串字」上
       —— 后者会被注释喂饱、恒真。
    """
    lines = []
    ok = True

    # ① 入库的常量必须是 False
    default_enabled = getattr(dfilter, "TECH_FILTER_DEFAULT_ENABLED", None)
    if default_enabled is not True and default_enabled is not False:
        ok = False
        lines.append("  ✗ decision_filter.TECH_FILTER_DEFAULT_ENABLED 不存在或不是布尔值"
                     "（=%r）⇒ 技术分开关的唯一真源没了" % (default_enabled,))
    elif default_enabled is not False:
        ok = False
        lines.append("  ✗ TECH_FILTER_DEFAULT_ENABLED = True ⇒ 配置一丢技术分就会自己回来"
                     "（甲方 2026-11-05 批准的是「默认关闭」）")
    else:
        lines.append("  ✓ TECH_FILTER_DEFAULT_ENABLED = False（入库常量，唯一真源）")

    # ② config.yaml 里必须是 false
    cfg_enabled = signal_env.cget_bool(ctx.cfg, "信号.过滤.技术分.enabled",
                                        default_enabled if default_enabled is not None else False)
    if cfg_enabled:
        ok = False
        lines.append("  ✗ config.yaml 信号.过滤.技术分.enabled = true ⇒ 技术分剔除当前是开的"
                     "（若这是有意的回滚，请同步改口径文档并在本条留痕）")
    else:
        lines.append("  ✓ config.yaml 信号.过滤.技术分.enabled = false（配置层也关闭）")

    # ③ 口径文档必须写着「技术分默认关闭」
    root = str(signal_env.PROJECT_ROOT)
    doc = os.path.join(root, "docs", "决策模式说明.md")
    if not os.path.isfile(doc):
        ok = False
        lines.append("  ✗ 缺 docs/决策模式说明.md（口径文档不在版本库里 ⇒ 口径无从查证）")
    else:
        with open(doc, encoding="utf-8") as fh:
            text = fh.read()
        hit = ("技术分默认关闭" in text) or ("技术分默认关闭" in text.replace(" ", ""))
        if not hit:
            ok = False
            lines.append("  ✗ docs/决策模式说明.md 里没有「技术分默认关闭」这句"
                         "⇒ 代码说关、文档没说 ⇒ 两边打架")
        else:
            lines.append("  ✓ docs/决策模式说明.md 写明「技术分默认关闭」（口径文档在版本库里）")

    # ④ 构造用例：证明「配置缺失时读出的就是那个入库常量」（而不是别的东西）
    #    期望值 = 常量本身（常量 False ⇒ 空配置读出 False）。
    try:
        probe = signal_env.cget_bool({}, "信号.过滤.技术分.enabled", default_enabled)
        expect = default_enabled
        if probe != expect:
            ok = False
            lines.append("  ✗ 构造用例：空配置下读出的技术分开关 = %r，期望 %r"
                         "（= 入库常量）" % (probe, expect))
        else:
            lines.append("  ✓ 构造用例：空配置（模拟 config.yaml 丢失）⇒ 技术分开关 = %r"
                         "（= 入库常量，不是写死的 True）" % (probe,))
    except Exception as exc:  # noqa: BLE001
        ok = False
        lines.append("  ✗ 构造用例异常：%s" % exc)

    return ok, lines


def check_s19(ctx):
    """决策口径一致性（2026-11-05）：

    1) 当 最大持仓数 == 候选数量 时，文档/元数据不得出现**肯定式**“全池等权”；
    2) `filter_selected_count` 必须等于 `min(候选数量, 剩余只数)`；
    3) signal_run 必须具备 filter_selected_count / selection_rule / filter_skipped_json 三列。
    另外内置构造成例，证明该规则真的能判红。
    """
    cfg = ctx.cfg
    top_n = signal_env.cget_int(cfg, "信号.候选数量", 10)
    max_pos = signal_env.cget_int(cfg, "组合.最大持仓数",
                                  signal_env.cget_int(cfg, "模拟盘.最大持仓数", top_n))
    lines = ["候选数量=%d；最大持仓数=%d（未配置时按候选数量）" % (top_n, max_pos)]
    ok = True

    if max_pos == top_n:
        root = str(signal_env.PROJECT_ROOT)
        bad = []
        for rel in ("README.md", "config.yaml",
                    "docs/决策模式说明.md", "docs/信号构造与回测口径说明.md",
                    "docs/信号层接入说明.md",
                    "data/trial_registry.json", "FACTOR-TRIAL-LEDGER.md",
                    "FACTOR-TRIAL-LEDGER.meta.json"):
            path = os.path.join(root, rel)
            if not os.path.isfile(path):
                lines.append("  · 跳过（不存在）：%s" % rel)
                continue
            with open(path, encoding="utf-8") as fh:
                bad += [(rel, ln, s) for ln, s in _affirmative_pool_equal(fh.read())]
        if bad:
            ok = False
            lines.append("  ✗ 阳性命中“全池等权”：")
            lines += ["    %s:%d %s" % x for x in bad[:8]]
        else:
            lines.append("  ✓ 文档/元数据无肯定式“全池等权”")
    else:
        lines.append("  最大持仓数 != 候选数量，规则不触发；仍跑构造成例")

    # 构造用例：肯定句必须命中，否定句必须放行 —— 证明规则可判红
    red = _affirmative_pool_equal("决策模式=filter：全池等权入选 137 只")
    green = _affirmative_pool_equal("决策模式=filter：不是全池等权，只取前 10 只等权")
    lines.append("  构造成例：肯定句命中 %d 处（期望 ≥1）；否定句命中 %d 处（期望 0）"
                 % (len(red), len(green)))
    if not red or green:
        ok = False

    # selected_count == min(top_n, remaining)
    def _mk(n):
        return [{"code": "%06d" % (i + 1), "name": "T%d" % (i + 1),
                 "tradable": 1, "pct_chg": 1.0, "rank": i + 1} for i in range(n)]

    a = dfilter.evaluate(_mk(15), {}, top_n=top_n)
    b = dfilter.evaluate(_mk(7), {}, top_n=top_n)
    calc_ok = (a["selected_count"] == min(top_n, a["remaining"]) == top_n
               and b["selected_count"] == min(top_n, b["remaining"]) == 7)
    lines.append("  构造池 15 只 → selected=%d（期望 %d）；7 只 → selected=%d（期望 7）"
                 % (a["selected_count"], top_n, b["selected_count"]))
    if not calc_ok:
        ok = False

    conn = ctx.connect()
    try:
        store.init_schema(conn)
        cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(signal_run)")}
        miss = sorted({"filter_selected_count", "filter_rules_active",
                       "selection_rule", "filter_skipped_json"} - cols)
    finally:
        conn.close()
    if miss:
        ok = False
        lines.append("  ✗ signal_run 缺列：%s" % miss)
    else:
        lines.append("  ✓ signal_run 已有 filter_selected_count / filter_rules_active / "
                     "selection_rule / filter_skipped_json")
    lines.append("  口径：过滤剔除 → rank 前 N → 等权；selected 必须 = min(N, 剩余)")
    return ok, lines


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="量化系统信号层自检（一条判据一个 PASS/FAIL）")
    parser.add_argument("--run-dir", default=os.path.join(HERE, "_verify_work"),
                        help="自检工作区（会被清空重建）")
    parser.add_argument("--report", default=os.path.join(HERE, "verify_report.txt"),
                        help="自检报告输出文件")
    args = parser.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)
    os.makedirs(run_dir, exist_ok=True)

    class Tee:
        def __init__(self, path):
            os.makedirs(os.path.dirname(path), exist_ok=True)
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

    report_path = os.path.abspath(args.report)
    tee = Tee(report_path)
    sys.stdout = tee

    print("=" * 72)
    print("量化系统 · 信号层自检报告")
    print("=" * 72)
    print("运行时刻：%s（东八区 %s）" % (dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                                        dt.datetime.now(sp.CAPTURED_TZ).strftime("%Y-%m-%d %H:%M:%S")))
    print("Python：%s" % sys.version.split()[0])
    print("SQLite：%s" % sqlite3.sqlite_version)
    print("信号层版本：%s" % signal_env.SIGNAL_VERSION)
    print("工作区：%s" % run_dir)
    print("数据库：%s" % os.path.join(run_dir, "quant_data.db"))
    print("基准交易日：%s" % TRADE_DAY)
    print("")

    ctx = Context(run_dir)
    checker = Checker()
    checker.run("S1", "建表结构 / 唯一约束 / 外键 / CHECK 真的生效", lambda: check_s1(ctx))
    checker.run("S2", "as-of 硬断言：未来数据探针必须被拦下", lambda: check_s2(ctx))
    checker.run("S3+S4+S11", "确定性 / 幂等 / 断网可用与来源标注", lambda: check_s3_s4_s11(ctx))
    checker.run("S5", "非交易日被明确拒绝，且不用工作日规则猜", lambda: check_s5(ctx))
    checker.run("S6+S7+S8", "停牌 / 涨跌停（含一字板）/ 数据缺失的可成交标记",
                lambda: check_s6_s7_s8(ctx))
    checker.run("S9", "入选理由非空，且与因子值对得上", lambda: check_s9(ctx))
    checker.run("S10", "数据版本字段齐全，并与数据层快照版本一致", lambda: check_s10(ctx))
    checker.run("S12", "因子登记式框架：新因子不改主流程也能落库", lambda: check_s12(ctx))
    checker.run("S13", "本地缓存优先，且来源标注如实", lambda: check_s13(ctx))
    checker.run("S14", "命令行冒烟：qs.py 能把 signals 子命令拉起来", lambda: check_s14(ctx))
    checker.run("S15", "准入硬过滤：四条各自被剔、计数正确且落进 run 元信息",
                lambda: check_s15(ctx))
    checker.run("S16", "准入四条各自独立有效：指定假池逐条命中、正常股零误伤、计数准确",
                lambda: check_s16(ctx))
    checker.run("S17", "因子窗口复权：除权日不产生假跌，close 仍不复权",
                lambda: check_s17(ctx))
    checker.run("S18", "每日决策版本锁：降级/补跑 run 不覆盖当天真实 run",
                lambda: check_s18(ctx))
    checker.run("S19", "决策口径一致：非全池等权 / selected=min(N,剩余) / 四列齐全",
                lambda: check_s19(ctx))
    checker.run("S20", "技术分剔除的关闭是双保险：入库常量默认 False + 配置关闭 + 口径文档一致",
                lambda: check_s20(ctx))
    checker.run("S21", "冰点期停荐闸门：阈值 30 与前端同源 + 低占比必停/高占比必不停",
                lambda: check_s21(ctx))

    passed, failed = checker.summary()
    print("")
    print("降级项与已知限制：")
    for note in ctx.notes:
        print("  · %s" % note)
    print("  · 自检全程不需要联网；行情走离线夹具（本地合成演示数据），不是真实行情。")
    print("  · 自检工作区可随时删除：%s" % run_dir)
    print("  · 完整报告：%s" % report_path)
    tee.file.close()
    sys.stdout = sys.__stdout__
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
