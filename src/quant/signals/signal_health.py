# -*- coding: utf-8 -*-
"""信号有效性判据（signal-health-0.3.0，2026-11-05 池子缩水硬检查 + 名称表新鲜度）。

为什么需要这一层
----------------
旧闸门只数行数：「signal_quote 有 278 行」「SIGNAL=OK」就算产了信号。
但 2026-11-04 的真实故障是：06:52 盘前跑引擎，行情源只有 11-03 的 bar，
278 行 close 全空、tradable 全 0（untradable_code=NO_DATA），
照样落库、照样抢决策位、照样让日更全绿（假绿）。

更早的盲区（2026-11-05 补）：阈值分母是**当天自己的行数**
（`ceil(0.9 × 当日名单行数)`），池子无声缩水时阈值跟着缩，检查天然失效：
2026-10-27 意图池 255 只、只取到 33 只，旧判据 33/33 判绿。
所以这里把分母换成**不自我指涉的意图池**（`signal_run.pool_intent_count`）。

判据（任一条不过即红）
----------------------
  1. 当日 `signal_quote` 的 close 非空行数 >= ceil(0.9 × 意图池只数)；
  2. 当日决策 run 的 tradable=1 行数 >= 同一阈值（分母是意图池，不是落库行数）；
  3. 决策 run 必须存在，且没有被标 data_gap（空壳 run 不算决策）；
  4. 意图池只数 >= 绝对下限（配置 `信号.健康检查.意图池下限`，默认 200）；
  5. 当日意图池 vs 上一交易日决策 run 的意图池，缩水 <= 上限
     （配置 `信号.健康检查.意图池日缩水上限`，默认 20%）；
  6. 名称表 `src/quant/data/stock_names.json` 的 `as_of` 距今 <= 10 天
     （2026-11-05 新增）。ST/退市准入只靠名称判定，旧快照会让新 ST 漏判、
     已摘帽误剔；旧扁平格式没有时间戳 ⇒ 直接判红。
     【2026-11-13 补】判据由 `stock_name_table.status()` 统一给出，那边同时补了
     两条死判据：**空表**（names={} 配新鲜时间戳，旧版判绿）与 **count 不自洽**
     （`_meta.count` 与实际只数不符 = 内容被截断/改写）。名称表空 ⇒ 每只票 name 为空
     ⇒ ST 挡门整段失效，所以「时间戳新」不等于「名称可用」。新版格式坏掉
     （names 不是对象 / 键丢失）现在抛错，不再退化成扁平解析 —— 旧退化会把
     `_meta` 当成一只股票；`universe.stock_names()` 已改为共用同一份解析。
     ⚠️ 编号口径：本列表按**判据**编号（名称表是第 6 条），而 `reasons` 文案里的
     「判据 ④」用的是 evaluate 的**执行步骤**号（①行情 ②决策run ③行情阈值
     ④名称表 ⑤覆盖率 ⑥口径）。两套号不是一回事，查文案时别按本列表对号。

观测项（不判红，只让缺口可见）
------------------------------
  · `coverage` = 权威池 / 研究样本（只数读 `pool_registry`，不自己数）。
    上面 6 条判据的分母都是意图池，而意图池源自 daily 池（当天真取到行情的票）——
    池子定义本身就把「没取到的票」排除在分母外，残池再大也判绿。
    覆盖率低于告警线（配置 `信号.健康检查.选股域覆盖率下限`，默认 80%）只进
    `warnings`，**不进 `reasons`、不影响 `ok`**：这是可见性补丁，不是新判据。
  · `quoteCaliber` = signal_quote 当日**去重只数** / 引擎用过的只数（配置
    `信号.健康检查.行情口径倍数上限`，默认 1.5 倍）。分母优先用意图池，老 run
    没有该列时退回决策名单行数（分子分母来自两张表，不构成自我指涉）。
    这张表会被历史回填与
    缓存倾倒灌进引擎从未吃过的票：2026-10-31 的回填把 10-23 从 257 行灌成
    4618 行（写入时间比那天的快照晚 5 天）；11-02 一次 local-cache 倾倒写了
    4615 行，而那个 run 只声明 278。后果有三处，都不在既有判据视野里：
    判据①在这些日子恒真（行情侧独立防线失效）、`daily_snapshot` 会把回填行
    当成「引擎当天实际吃到的输入」、日更池定义（最近信号日 `GROUP BY code`）
    若被倾倒在最新一天就会直接喂大权威池。同样只进 `warnings`，不影响 `ok`。

字段口径
--------
  · `pool_intent_count` = 本应取到：registry authority 经过准入剔除（北交所/科创板/
    ST/高价）后、进入行情取数阶段的只数。取数失败/停牌的票仍在意图池里，
    所以它不会跟着「取到多少」一起缩。
  · `universe_size` = 实际取到：成功拿到行情、并且仍在池内（再减高价剔除）的只数。
  · 老 run（2026-11-05 之前落库）没有 `pool_intent_count`：分母退回行数并标
    `legacy=True`，同时**判红**——没有意图池就无法证明没缩水，不能静默放行。

阈值依据（2026-11-05 对 signal_run / signal_row 的只读实测）
----------------------------------------------------------
  · 意图池正常区间：10-27~10-30 为 255，11-02 为 288（authority 329 剔除科创板 20 /
    高价 21 后），11-03/11-04 为 278；下限取 200，明显低于 255 的谷底，
    只拦「掉到 200 以下」的结构性崩塌，不拦正常的成分调整。
  · 正常日 tradable/意图池：277/278=99.6%、272/278=97.8%、274/288=95.1%、
    255/255=100%；90% 留出至少 5 个百分点余量。
  · 故障日：33/255=12.9%（2026-10-27 取数失败 222 只）、0/278=0%（2026-11-04 空壳）。
  · 日间缩水：实测最大单日变化 288→278（-3.5%）、255→288（+12.9%，变大），
    20% 上限不会误报；构造的 278→190（-31.7%）必红。
"""

from __future__ import annotations

import math
import sqlite3
from typing import Dict, Optional

import signal_store as store
from quant.data import pool_registry as pools
from quant.data import stock_name_table as nametable

VERSION = "signal-health-0.3.0"
MIN_RATIO = 0.9                 # 阈值比例；依据见模块头注
MIN_COUNT = 1                   # 下限：再小的池也至少要有一行有结论
DEFAULT_MIN_INTENT = 200        # 意图池绝对下限（配置键：信号.健康检查.意图池下限）
DEFAULT_MAX_SHRINK = 0.2        # 意图池日间缩水上限（配置键：信号.健康检查.意图池日缩水上限）
KEY_MIN_INTENT = "信号.健康检查.意图池下限"
KEY_MAX_SHRINK = "信号.健康检查.意图池日缩水上限"
DEFAULT_COVERAGE_WARN = 0.8     # 选股域覆盖率告警线（观测项，不判红）
KEY_COVERAGE_WARN = "信号.健康检查.选股域覆盖率下限"
DEFAULT_CALIBER_WARN = 1.5      # 行情去重只数 / 意图池 的告警倍数（观测项，不判红）
KEY_CALIBER_WARN = "信号.健康检查.行情口径倍数上限"


def _field(row, key: str, idx: int):
    """兼容两种连接：store.connect() 返回 sqlite3.Row，裸 sqlite3.connect() 返回 tuple。

    2026-11-04 发现：freshness_gate 用裸连接，`run["run_id"]` 直接 TypeError，
    源被记成 absent（gate 反而变绿）—— 判据模块必须自己不挑连接类型。
    """
    try:
        return row[key]
    except (IndexError, TypeError, KeyError):
        return row[idx]


def _threshold(base: int) -> int:
    return max(MIN_COUNT, int(math.ceil(float(MIN_RATIO) * max(int(base or 0), 0))))


def _config(cfg: Optional[dict]) -> tuple:
    """读四个阈值；配置读不到就退回默认值（不因配置故障误杀，也不改判据口径）。"""
    try:
        import signal_env
        c = cfg if cfg is not None else signal_env.load_cfg()
        return (signal_env.cget_int(c, KEY_MIN_INTENT, DEFAULT_MIN_INTENT),
                signal_env.cget_float(c, KEY_MAX_SHRINK, DEFAULT_MAX_SHRINK),
                signal_env.cget_float(c, KEY_COVERAGE_WARN, DEFAULT_COVERAGE_WARN),
                signal_env.cget_float(c, KEY_CALIBER_WARN, DEFAULT_CALIBER_WARN))
    except Exception:                       # noqa: BLE001 - 配置层故障不应改变判据
        return (DEFAULT_MIN_INTENT, DEFAULT_MAX_SHRINK, DEFAULT_COVERAGE_WARN,
                DEFAULT_CALIBER_WARN)


def _coverage(conn: sqlite3.Connection, warn_below: float) -> Dict:
    """选股域覆盖率 = 权威池 / 研究样本（**观测项，不判红**）。

    为什么要单列：判据①~⑤的分母是意图池，而意图池源自 daily 池（当天真取到行情的票）——
    池子定义本身就把「没取到的票」排除在分母外，于是残池再大也判绿。
    这里把缺口如实报出来，但不改既有判据口径（只进 warnings，不进 reasons）。
    池只数一律读注册表（pool_registry 铁律 1：不许自己数一遍）。
    """
    out: Dict = {"authority": None, "research": None, "display": None,
                 "asOf": None, "ratio": None, "warnBelow": float(warn_below),
                 "level": "unknown", "note": ""}
    try:
        rows = conn.execute(
            "SELECT pool_id, size, size_known, as_of FROM pool_registry").fetchall()
    except sqlite3.Error as exc:
        out["note"] = "池注册表读不了，选股域覆盖率判不了：%s" % type(exc).__name__
        return out
    for r in rows:
        pid = str(r[0])
        if pid not in (pools.POOL_AUTHORITY, pools.POOL_RESEARCH, pools.POOL_DISPLAY):
            continue
        if r[2] and r[1] is not None:
            out[pid] = int(r[1])
        if pid == pools.POOL_AUTHORITY:
            # 注册表由 freshness_gate 在判据之后才刷新，as_of 可能是上一日：
            # 报出来，免得把一个陈旧覆盖率当成今天的实测。
            out["asOf"] = str(r[3]) if r[3] is not None else None
    auth, research = out["authority"], out["research"]
    if not auth or not research:
        out["note"] = "注册表缺 authority/research 实测只数，选股域覆盖率判不了"
        return out
    ratio = auth / float(research)
    out["ratio"] = round(ratio, 6)
    if ratio < warn_below:
        out["level"] = "warn"
        out["note"] = ("选股域覆盖率 %.1f%%（权威池 %d / 研究样本 %d，告警线 %.0f%%）："
                       "日更未覆盖研究样本，意图池判据看不见这个缺口"
                       % (100.0 * ratio, auth, research, 100.0 * warn_below))
    else:
        out["level"] = "ok"
    return out


def _quote_caliber(conn: sqlite3.Connection, day: str, intent: Optional[int],
                   warn_above: float, row_count: Optional[int] = None) -> Dict:
    """行情表口径：signal_quote 当日**去重只数** / 引擎用过的只数（观测项，不判红）。

    判据①数的是 signal_quote 的 close 非空行数，但这张表会被历史回填与缓存
    倾倒灌进引擎从未吃过的票（实测时间线与只数见模块头注）。表一旦比引擎用过
    的只数大出一截，判据①就恒真、快照会把回填行当成引擎输入、日更池定义也可能
    被喂大。这里如实报倍数与来源分解，只进 warnings，不改判据口径。

    分母优先用意图池；老 run（2026-11-05 之前）没有该列，退回**决策名单行数**。
    这不是自我指涉：分子来自 signal_quote、分母来自 signal_row，是两张表；
    倾倒只灌行情表，名单行数不动，倍数照样上升。实测被污染的日子全是老 run，
    没有这个回退，观测项在现存污染日只会报 unknown，等于白做。

    用去重只数而不是行数：日更池的口径是 `pool_registry._codes_daily` 的
    `GROUP BY code`（该表 PRIMARY KEY(trade_date,code) 已保证一日一票一行）。
    """
    out: Dict = {"quoteCodes": None, "quoteRows": None, "intent": intent,
                 "rowCount": row_count, "basis": None, "ratio": None,
                 "bySource": {}, "warnAbove": float(warn_above),
                 "level": "unknown", "note": ""}
    try:
        row = conn.execute(
            "SELECT COUNT(*), COUNT(DISTINCT code) FROM signal_quote "
            "WHERE trade_date = ?", (day,)).fetchone()
        out["quoteRows"], out["quoteCodes"] = int(row[0] or 0), int(row[1] or 0)
        out["bySource"] = {str(r[0] or "(未标注)"): int(r[1]) for r in conn.execute(
            "SELECT source, COUNT(*) FROM signal_quote WHERE trade_date = ? "
            "GROUP BY source ORDER BY COUNT(*) DESC", (day,))}
    except sqlite3.Error as exc:
        out["note"] = "signal_quote 读不了，行情口径判不了：%s" % type(exc).__name__
        return out
    if intent and intent > 0:
        denom, out["basis"] = int(intent), "pool_intent"
    elif row_count and row_count > 0:
        denom, out["basis"] = int(row_count), "row_count(legacy)"
    else:
        out["note"] = ("当日没有意图池只数、也没有决策名单行数，"
                       "行情口径无从比较（判不了，不判红）")
        return out
    ratio = out["quoteCodes"] / float(denom)
    out["ratio"] = round(ratio, 6)
    if ratio > warn_above:
        out["level"] = "warn"
        src = "、".join("%s×%d" % (k, v) for k, v in out["bySource"].items())
        out["note"] = ("行情表口径 %.1f 倍于引擎用过的只数（signal_quote 去重 %d 只 / "
                       "分母 %d 只，口径 %s，告警线 %.1f 倍；来源 %s）：表里有引擎"
                       "没吃过的票，判据①的行情侧防线恒真，快照与日更池定义也会被喂大"
                       % (ratio, out["quoteCodes"], denom, out["basis"],
                          float(warn_above), src))
    else:
        out["level"] = "ok"
    return out


def _intent_of(conn: sqlite3.Connection, run_id: str) -> Optional[int]:
    """按 run_id 单独取 `pool_intent_count`。

    为什么不用 `_field(run, ...)`：新列在「新建表」和「老表 ALTER」下的**列序号不同**，
    tuple 行按序号取会张冠李戴。显式 SELECT 一列，序号恒为 0。
    """
    try:
        row = conn.execute("SELECT pool_intent_count FROM signal_run WHERE run_id = ?",
                           (run_id,)).fetchone()
    except sqlite3.Error:
        return None
    if row is None:
        return None
    try:
        val = row[0]
    except (IndexError, TypeError, KeyError):
        return None
    return int(val) if val is not None else None


def _prev_run(conn: sqlite3.Connection, day: str) -> Optional[tuple]:
    """上一交易日（严格更早）的第一份**有可交易行**的决策 run。

    返回 (trade_date, run_id, pool_intent_count) 或 None。
    data_gap / 影子 run 不参与比较（它们不代表当天的真实池）。
    """
    sql = ("SELECT trade_date, run_id, pool_intent_count FROM signal_run "
           "WHERE trade_date < ? AND is_decision = 1 AND is_shadow = 0 "
           "AND (run_status IS NULL OR run_status != 'data_gap') "
           "AND EXISTS (SELECT 1 FROM signal_row r "
           "            WHERE r.run_id = signal_run.run_id AND r.tradable = 1) "
           "ORDER BY trade_date DESC, created_at DESC, run_id DESC LIMIT 1")
    try:
        row = conn.execute(sql, (day,)).fetchone()
    except sqlite3.Error:
        # 极老库可能还没有 is_shadow / run_status 列：退回最小查询，宁可少判不误杀
        try:
            row = conn.execute(
                "SELECT trade_date, run_id, pool_intent_count FROM signal_run "
                "WHERE trade_date < ? AND is_decision = 1 "
                "ORDER BY trade_date DESC, created_at DESC LIMIT 1", (day,)).fetchone()
        except sqlite3.Error:
            return None
    if row is None:
        return None
    return (str(row[0]), str(row[1]),
            int(row[2]) if row[2] is not None else None)


def evaluate(conn: sqlite3.Connection, trade_date: str,
             min_ratio: float = MIN_RATIO, cfg: Optional[dict] = None) -> Dict:
    """判定某个交易日的信号是否「真的有结论」。

    返回 dict（可直接进 JSON 报告）：
      tradeDate / runId / rowCount / tradable / noData / noDataRatio /
      quoteRows / quoteCloseRows / threshold / thresholdBasis /
      poolIntentCount / intentThreshold / legacy /
      prevTradeDate / prevIntentCount / shrinkRatio /
      minIntentFloor / maxShrink / coverage / quoteCaliber / warnings / ok / reasons
    ok=False 时 reasons 里逐条写清为什么（给告警和页面用，不写「未知错误」）。
    `threshold` 是本次实际生效的阈值（有意图池时 = ceil(0.9×意图池)，legacy 时 = ceil(0.9×行数)）。
    `coverage`（选股域覆盖率）与 `quoteCaliber`（行情表口径倍数）都是观测项，
    只进 warnings，**不影响 ok**。
    """
    day = str(trade_date)
    floor_intent, max_shrink, coverage_warn, caliber_warn = _config(cfg)
    out: Dict = {
        "tradeDate": day, "runId": None, "rowCount": 0, "tradable": 0,
        "noData": 0, "noDataRatio": None, "quoteRows": 0, "quoteCloseRows": 0,
        "threshold": 0, "thresholdBasis": "quote_rows", "intentThreshold": 0,
        "poolIntentCount": None, "legacy": False,
        "prevTradeDate": None, "prevIntentCount": None, "shrinkRatio": None,
        "minIntentFloor": int(floor_intent), "maxShrink": float(max_shrink),
        "coverage": None, "quoteCaliber": None,
        "warnings": [], "ok": False, "reasons": [],
    }
    reasons = out["reasons"]
    warnings = out["warnings"]

    # ① 当日行情快照：有没有当天的 bar（close 非空）
    try:
        row = conn.execute(
            "SELECT COUNT(*), SUM(CASE WHEN close IS NOT NULL THEN 1 ELSE 0 END) "
            "FROM signal_quote WHERE trade_date = ?", (day,)).fetchone()
        out["quoteRows"] = int(row[0] or 0)
        out["quoteCloseRows"] = int(row[1] or 0)
    except sqlite3.Error as exc:
        reasons.append("signal_quote 读不了：%s" % type(exc).__name__)

    # ② 当日决策 run 的可交易行数
    try:
        run = store.latest_run(conn, day)
    except sqlite3.Error as exc:
        run = None
        reasons.append("signal_run 读不了：%s" % type(exc).__name__)
    if run is None:
        reasons.append("当日没有可用决策 run（不存在或已被标 data_gap）")
        out["threshold"] = _threshold(out["quoteRows"])
    else:
        out["runId"] = str(_field(run, "run_id", 0))
        out["rowCount"] = int(_field(run, "row_count", 9) or 0)
        agg = conn.execute(
            "SELECT COUNT(*), "
            "SUM(CASE WHEN tradable = 1 THEN 1 ELSE 0 END), "
            "SUM(CASE WHEN untradable_code = 'NO_DATA' THEN 1 ELSE 0 END) "
            "FROM signal_row WHERE run_id = ?", (out["runId"],)).fetchone()
        out["rowCount"] = int(agg[0] or 0) or out["rowCount"]
        out["tradable"] = int(agg[1] or 0)
        out["noData"] = int(agg[2] or 0)
        if out["rowCount"]:
            out["noDataRatio"] = round(out["noData"] / float(out["rowCount"]), 6)

        intent = _intent_of(conn, out["runId"])
        out["poolIntentCount"] = intent
        if intent is None:
            # 【legacy 降级】老 run 没有意图池字段：分母退回行数，但**判红**——
            # 没有意图池就证明不了池子没缩水，静默放行等于把 10-27 的坑留在原地。
            out["legacy"] = True
            out["thresholdBasis"] = "row_count(legacy)"
            out["threshold"] = _threshold(out["rowCount"])
            out["intentThreshold"] = out["threshold"]
            reasons.append(
                "该 run 缺 pool_intent_count（旧版落库）：无法验证池子是否缩水，"
                "legacy 降级判红（可交易 %d / 行数 %d）"
                % (out["tradable"], out["rowCount"]))
        elif intent <= 0:
            out["thresholdBasis"] = "pool_intent"
            out["threshold"] = _threshold(0)
            out["intentThreshold"] = out["threshold"]
            reasons.append("意图池只数为 0（pool_intent_count=0），当日没有可取数标的")
        else:
            out["thresholdBasis"] = "pool_intent"
            out["threshold"] = _threshold(intent)
            out["intentThreshold"] = out["threshold"]

            # 判据 2：可交易行 >= 90% × 意图池（分母不自我指涉）
            if out["tradable"] < out["threshold"]:
                reasons.append(
                    "意图池可交易覆盖 %d/%d=%.1f%% < %.0f%%（阈值 %d，缺 %d 只；"
                    "NO_DATA %d 只）"
                    % (out["tradable"], intent, 100.0 * out["tradable"] / intent,
                       100.0 * float(min_ratio), out["threshold"],
                       max(0, out["threshold"] - out["tradable"]), out["noData"]))

            # 判据 4：绝对下限
            if intent < out["minIntentFloor"]:
                reasons.append(
                    "意图池只数 %d < 绝对下限 %d（配置键 %s）"
                    % (intent, out["minIntentFloor"], KEY_MIN_INTENT))

        # 判据 5：日间缩水（只在今天有意图池时比较）
        if intent is not None:
            prev = _prev_run(conn, day)
            if prev is None:
                warnings.append("没有上一交易日决策 run，跳过日间缩水检查")
            else:
                out["prevTradeDate"], _, prev_intent = prev
                out["prevIntentCount"] = prev_intent
                if prev_intent is None:
                    warnings.append("上一交易日 run 缺 pool_intent_count，跳过日间缩水检查")
                elif prev_intent > 0:
                    shrink = (prev_intent - intent) / float(prev_intent)
                    out["shrinkRatio"] = round(shrink, 6)
                    if shrink > max_shrink:
                        reasons.append(
                            "意图池日间缩水 %.1f%%（%s 的 %d → %s 的 %d）> 上限 %.0f%%"
                            "（配置键 %s）"
                            % (100.0 * shrink, out["prevTradeDate"], prev_intent, day,
                               intent, 100.0 * float(max_shrink), KEY_MAX_SHRINK))

    # ③ 行情快照阈值（用同一个生效阈值；决策 run 缺失时退回行情行数）
    if out["quoteCloseRows"] < out["threshold"]:
        reasons.append("signal_quote 当日 close 非空 %d < 阈值 %d（共 %d 行）"
                       % (out["quoteCloseRows"], out["threshold"], out["quoteRows"]))

    # ④ 名称表新鲜度（2026-11-05 新增判据）：ST/退市只靠名称判定，
    #    09-11 的旧表到 11-05 已漏判 2 只新 ST、误剔 5 只摘帽。名称过期 = 准入判据过期。
    try:
        nt = nametable.status(max_age_days=nametable.MAX_AGE_DAYS)
    except Exception as exc:                   # noqa: BLE001 —— 判不了也要判红，不能静默放行
        nt = {"ok": False, "note": "名称表新鲜度判不了：%s" % exc, "asOf": None, "ageDays": None}
    out["nameTable"] = nt
    if not nt.get("ok"):
        reasons.append("名称表不新鲜：%s（判据 ④，阈值 %d 天）"
                       % (nt.get("note") or "未知", nametable.MAX_AGE_DAYS))

    # ⑤ 选股域覆盖率（观测项，不判红）：让残池可见，但不改既有判据口径。
    out["coverage"] = _coverage(conn, coverage_warn)
    if out["coverage"]["note"]:
        warnings.append(out["coverage"]["note"])

    # ⑥ 行情表口径（观测项，不判红）：让回填/倾倒灌进来的票可见。
    #    判据①数 signal_quote 的行数，表被喂大后它恒真 —— 缺口必须另有出口。
    out["quoteCaliber"] = _quote_caliber(conn, day, out["poolIntentCount"],
                                         caliber_warn, out["rowCount"])
    if out["quoteCaliber"]["note"]:
        warnings.append(out["quoteCaliber"]["note"])

    out["ok"] = not reasons
    return out
