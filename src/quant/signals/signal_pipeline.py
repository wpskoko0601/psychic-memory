# -*- coding: utf-8 -*-
"""信号层 · 主流程：从行情算出「当日候选名单」。

一句话说明它干了什么：
    选定交易日 → 取行情（真实源 / 缓存 / 离线夹具）→ 切到 as-of → 算因子
    → 横截面打分排名 → 判断能不能成交 → 写入选理由 → 落库（幂等）。

三条纪律，都写在代码里而不是注释里：
  · as-of：每只标的的 K 线都先用 slice_as_of() 切到当日，里面是硬断言，
    任何晚于交易日的 K 线都会直接抛 FutureDataError。
  · 交易日：只认交易日历表，非交易日和日历未覆盖的日期一律拒绝，
    绝不用「工作日」规则去猜。
  · 幂等：run_id 与名单指纹都由内容推导，同样的输入重跑得到同一行，不新增。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import re
import sqlite3
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import copy

import signal_env
import factor_lib as fl
import reason_text as rt
import quote_source as qs
import signal_store as store
import tradability as td
import universe as uni
import decision_filter as df

signal_env.ensure_paths()
import trade_calendar as tcal            # noqa: E402  （数据层模块，平铺导入）
import adjust_store as astore            # noqa: E402  （复权因子；缺失按 1.0 并标注）
try:
    import market_breadth as mb          # noqa: E402  （全市场宽度快照 · 任务 #51）
except Exception as _mb_exc:             # 采集层缺失不许拖垮决策，但必须留痕并显式降级
    mb = None
    MARKET_BREADTH_IMPORT_ERROR = "%s: %s" % (type(_mb_exc).__name__, _mb_exc)
else:
    MARKET_BREADTH_IMPORT_ERROR = ""

# 参数管控（第六批）：每次运行前校验 11 个受管控参数，不一致且没走合法入口就拒绝运行。
from quant.core import param_guard as pguard      # noqa: E402

CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))

HIT_SCORE = 0.6            # 横截面归一得分 >= 0.6 记为「强项」，用来写入选理由
SIGNAL_LONG = "LONG_CANDIDATE"
SIGNAL_WATCH = "WATCH"
SIGNAL_EXCLUDED = "EXCLUDED"

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class SignalError(Exception):
    """信号层通用异常。"""


class NotTradeDateError(SignalError):
    """目标日期不是交易日。"""


class CalendarOutOfRangeError(NotTradeDateError):
    """目标日期超出交易日历的覆盖范围（不许用工作日规则猜）。"""


@dataclass
class SignalRunResult:
    run_id: str
    trade_date: str
    reused: bool
    data_source: str
    is_realtime: bool
    origin: str
    data_snapshot_id: Optional[str]
    data_version_tag: str
    fingerprint: str
    config_fingerprint: str
    universe_size: int
    rows: List[Dict]
    quote_fingerprint: str
    source_note: str = ""
    universe_source: str = ""
    source_order: str = ""
    regime: str = ""                 # 本次信号用的市场状态（bull/bear/unknown）
    direction_summary: str = ""      # 因子方向一句话摘要（可追溯）
    universe_filter: str = ""        # 准入过滤剔除计数，如「高价 3 / ST 1 / 北交所 5 / 科创板 2」
    decision_mode: str = "top10"     # filter=过滤剔除后 rank 前 N 只等权 / top10=原有选股
    filter_summary: Dict = field(default_factory=dict)   # 4 条过滤的计数/剩余/缺字段
    shadow_run_id: str = ""          # 影子 top10 run（只记录不决策），top10 模式下为空
    pool_intent_count: int = 0       # 本应取到（准入剔除后进入取数阶段）；0=未记录

    def candidates(self) -> List[Dict]:
        return [r for r in self.rows if r["signal_type"] == SIGNAL_LONG]

    def brief(self) -> str:
        return ("交易日 %s：%d 个标的，候选 %d 个，数据来源 %s，数据版本 %s，名单指纹 %s"
                % (self.trade_date, len(self.rows), len(self.candidates()),
                   self.data_source, self.data_version_tag, self.fingerprint))


# ---------------------------------------------------------------------------
# 交易日：只认交易日历
# ---------------------------------------------------------------------------
def calendar_bounds(conn: sqlite3.Connection) -> Tuple[Optional[str], Optional[str]]:
    row = conn.execute(
        "SELECT MIN(cal_date) AS lo, MAX(cal_date) AS hi FROM trade_calendar WHERE exchange = ?",
        (tcal.DEFAULT_EXCHANGE,)).fetchone()
    return (row["lo"], row["hi"]) if row else (None, None)


def last_open_day(conn: sqlite3.Connection, on_or_before: str) -> Optional[str]:
    row = conn.execute(
        "SELECT MAX(cal_date) AS d FROM trade_calendar "
        "WHERE exchange = ? AND is_open = 1 AND cal_date <= ?",
        (tcal.DEFAULT_EXCHANGE, str(on_or_before))).fetchone()
    return row["d"] if row and row["d"] else None


def resolve_trade_date(conn: sqlite3.Connection, day: Optional[str] = None,
                       today: Optional[str] = None) -> str:
    """把用户给的日期定死成交易日；不合法就明确拒绝。"""
    lo, hi = calendar_bounds(conn)
    if not lo:
        raise CalendarOutOfRangeError(
            "交易日历表是空的：先跑一次数据层（src\\quant\\data\\run_daily_data_layer.bat）再来。")

    if day:
        text = str(day).strip()[:10]
        if not DATE_RE.match(text):
            raise SignalError("日期格式不对：%s，要写成 2026-09-30 这样" % day)
        if text < lo or text > hi:
            raise CalendarOutOfRangeError(
                "%s 不在交易日历覆盖范围（%s ~ %s）内。系统不会用「工作日」规则去猜，"
                "请先同步更完整的日历。" % (text, lo, hi))
        if not tcal.is_trade_date(conn, text):
            raise NotTradeDateError("%s 不是交易日（查交易日历表得出，未用工作日规则推断）" % text)
        return text

    ref = today or dt.datetime.now(CAPTURED_TZ).strftime("%Y-%m-%d")
    found = last_open_day(conn, ref)
    if not found:
        raise NotTradeDateError("在 %s 之前找不到任何开市日" % ref)
    return found


# ---------------------------------------------------------------------------
# 因子 → 得分 → 可成交 → 理由
# ---------------------------------------------------------------------------
def config_fingerprint(params_map: Dict[str, Dict], weighted_names: Sequence[str],
                       extra: Dict) -> str:
    payload = {
        "params": {k: {kk: round(float(vv), 6) for kk, vv in sorted(v.items())}
                   for k, v in sorted(params_map.items())},
        "factors": list(weighted_names),
        "extra": {k: extra[k] for k in sorted(extra)},
        "version": signal_env.SIGNAL_VERSION,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()[:16]


def build_rows(day: str, qset: qs.QuoteSet, specs: Sequence[fl.FactorSpec],
               params_map: Dict[str, Dict], top_n: int,
               display_of=None, dir_map: Optional[Dict[str, bool]] = None,
               adj_map: Optional[Dict[str, Dict[str, float]]] = None
               ) -> Tuple[List[Dict], List[Dict]]:
    """算名单主体的两半：名单行 + 因子长表行。

    as-of 断言就发生在 fl.slice_as_of() 里面：只要 qset 里混进了交易日之后的 K 线，
    这里会立刻抛 FutureDataError。

    dir_map：因子名 -> 该信号日使用的方向（市场状态自适应时由调用方传入）；
    缺省 None 时用因子登记的方向（higher_is_better），保持向后兼容。

    adj_map：{code: {date: factor}} 除权调整因子（2026-10-27 接入）。
    **只用于因子窗口**：动量/均线/波动率在复权后的价格序列上算，避免除权日
    出现假跳空；`close`/`pct_chg`/可成交判定/成交价仍用不复权原始 K 线。
    缺失的票/日期按 1.0（与 adjust_store 的约定一致），调用方在 note 里标注覆盖数。
    """
    spec_of = {s.name: s for s in specs}
    if display_of is None:
        display_of = lambda n: fl.display_label(spec_of[n], params_map[n])   # noqa: E731

    values: Dict[str, Dict[str, Optional[float]]] = {}
    windows: Dict[str, List[fl.Bar]] = {}
    for code in qset.codes:
        window = fl.slice_as_of(qset.bars.get(code, []), day)
        windows[code] = window
        # 因子窗口走复权；raw window 留给 close / 可成交 / 成交价
        fac_for = (adj_map or {}).get(code)
        factor_window = fl.make_adj_window(window, fac_for)
        values[code] = {s.name: fl.compute_one(s, factor_window, params_map[s.name])
                        for s in specs}

    dir_of = {s.name: (dir_map.get(s.name) if dir_map else None) for s in specs}
    norms: Dict[str, Dict[str, Optional[float]]] = {}
    for spec in specs:
        direction = dir_of.get(spec.name)
        if direction is None:
            direction = spec.higher_is_better
        norms[spec.name] = fl.normalize_cross_section(
            {c: values[c][spec.name] for c in qset.codes}, direction)

    weight_of = lambda s: float(params_map[s.name].get("weight", s.weight))   # noqa: E731
    scored = []
    for code in qset.codes:
        num = 0.0
        den = 0.0
        for spec in specs:
            n = norms[spec.name].get(code)
            if n is None:
                continue
            num += weight_of(spec) * n
            den += weight_of(spec)
        score = round(num / den, 6) if den > 0 else None
        scored.append((code, score))
    ranked = sorted(scored, key=lambda kv: (kv[1] is None, -(kv[1] or 0.0), kv[0]))
    rank_of = {code: (i + 1 if score is not None else None) for i, (code, score) in enumerate(ranked)}
    score_of = dict(scored)

    rows: List[Dict] = []
    factor_rows: List[Dict] = []
    for code in qset.codes:
        window = windows[code]
        vals = values[code]
        spec_vals = {k: v for k, v in vals.items()}
        available = [n for n in vals if vals[n] is not None]
        hits = sorted([n for n in available if (norms[n].get(code) or 0.0) >= HIT_SCORE],
                      key=lambda n: -(norms[n].get(code) or 0.0))
        top_name = max(available, key=lambda n: (norms[n].get(code) or 0.0)) if available else None
        laggard = None
        if len(available) >= 2:      # 只有一个因子时不写「偏弱」，那是同一句话自己打自己
            laggard = min(available, key=lambda n: (norms[n].get(code) or 0.0))

        bar = None
        if window and window[-1].date == day:
            bar = window[-1]
        prev_close = window[-2].close if len(window) >= 2 else None
        tradable, ucode, ureason = td.assess(bar, prev_close, code,
                                             qset.names.get(code, "") or uni.name_of(code))
        pct = None
        if bar is not None and prev_close:
            pct = round((bar.close / prev_close - 1.0) * 100.0, 4)
        score = score_of.get(code)
        rank = rank_of.get(code)
        if not tradable:
            stype = SIGNAL_EXCLUDED
        elif rank is not None and rank <= int(top_n):
            stype = SIGNAL_LONG
        else:
            stype = SIGNAL_WATCH
        reason = rt.build_reason(lambda n: spec_of[n], params_map, spec_vals, hits, laggard,
                                 tradable, ureason, display_of, top_name=top_name)

        row = {
            # 【2026-11-05】名称回退：qset.names 来自 bar.name（缓存命中/个别源不给时会是空）
            #   ⇒ 用全市场名称表兜底。**只影响显示与 ST/涨停判定，不改任何数值口径**。
            "code": code, "name": qset.names.get(code, "") or uni.name_of(code),
            "close": round(bar.close, 4) if bar is not None else None,
            "pct_chg": pct,
            "factors_json": json.dumps({k: spec_vals[k] for k in sorted(spec_vals)},
                                       ensure_ascii=False, sort_keys=True),
            "score": score, "rank": rank, "signal_type": stype,
            "tradable": 1 if tradable else 0,
            "untradable_code": None if tradable else ucode,
            "untradable_reason": None if tradable else ureason,
            "reason": reason,
            "_factor_values": spec_vals,
        }
        for spec in specs:
            if spec.column:                      # 登记了专用列的因子，列里也要有值
                row[spec.column] = spec_vals[spec.name]
        rows.append(row)
        for spec in specs:
            factor_rows.append({
                "code": code, "factor": spec.name,
                "factor_label": display_of(spec.name),
                "raw_value": spec_vals[spec.name],
                "score": norms[spec.name].get(code),
                "weight": weight_of(spec),
                "is_hit": 1 if (norms[spec.name].get(code) or 0.0) >= HIT_SCORE else 0,
            })
    rows.sort(key=lambda r: (r["rank"] is None, r["rank"] or 0, r["code"]))
    factor_rows.sort(key=lambda f: (f["code"], f["factor"]))
    return rows, factor_rows


def rows_fingerprint(rows: Sequence[Dict]) -> str:
    """名单指纹：只由内容决定，跟运行时刻无关（所以连跑两次结果一致）。"""
    parts = []
    for r in sorted(rows, key=lambda x: x["code"]):
        parts.append("|".join([
            r["code"], str(r["close"]), str(r["pct_chg"]), r["factors_json"],
            str(r["score"]), str(r["rank"]), r["signal_type"], str(r["tradable"]),
            str(r["untradable_code"]), r["reason"],
        ]))
    raw = "\n".join(parts).encode("utf-8")
    return "md5:" + hashlib.md5(raw).hexdigest()


# ---------------------------------------------------------------------------
# 总入口
# ---------------------------------------------------------------------------
def run_signals(trade_date: Optional[str] = None, *, cfg: Optional[dict] = None,
                db: Optional[str] = None, cache: Optional[str] = None,
                pool: Optional[str] = None, offline: bool = False, refresh: bool = False,
                quiet: bool = False, universe: Optional[str] = None,
                source_order: Optional[str] = None,
                index_bars: Optional[Sequence[fl.Bar]] = None,
                backfill: bool = False,
                snapshot_version: Optional[str] = None) -> SignalRunResult:
    """跑一次信号，落库，返回结果。

    index_bars：大盘指数日线，供市场状态自适应因子方向。不填时：
      · 在线模式自动取 sh000001（失败则回退默认方向）；
      · offline 模式不联网，等同「无指数」→ 全部回退因子登记默认方向。
    自检脚本可显式注入合成指数，在断网下确定性地验证方向切换。

    backfill：补跑历史日开关（2026-10-23 甲方拍板）。True 时名单带
      backfill=1 + 快照版本号落库，与正常信号分开；补跑结果**不参与**
      任何因子/参数评估，唯一目的是让模拟盘/对账连续。
    snapshot_version：补跑所用行情快照的版本号（如 cache:quotes_20261019.json /
      signal_quote:backfill-20261019），如实标注「哪份快照喂出来的」。
    """
    cfg = cfg if cfg is not None else signal_env.load_cfg()
    db_path = signal_env.resolve_db(cfg, db)
    cache_dir = signal_env.resolve_cache(cfg, cache)

    conn = store.connect(db_path)
    try:
        store.init_schema(conn)
        # 参数守卫：受管控参数与基线指纹比对，不一致 → 留痕并抛错，本次不跑。
        pguard.guard_params("signal", cfg=cfg, conn=conn)
        specs = fl.all_factors()
        store.ensure_factor_columns(conn, specs)

        day = resolve_trade_date(conn, trade_date)
        params_map = {s.name: fl.resolve_params(s, cfg, signal_env.cget_float) for s in specs}
        top_n = signal_env.cget_int(cfg, "信号.候选数量", 5)
        codes = signal_env.pool_codes(cfg, pool)
        max_symbols = signal_env.cget_int(cfg, "信号.单次最多取数只数", 30)

        # 标的池：offline 固定用内置池（自检要能在断网下确定性通过），
        # 在线时按「信号.标的池来源」解析，来源如实标注。
        # 2026-10-26 巡检 C-1：默认来源改为 registry —— 引擎不再自己抓成分、自己数一遍，
        # 而是引用池注册表的权威池（唯一权威）。注册表缺席时 resolve_universe 会如实
        # 降级并在 note 里写明"这次用的是成分快照"，不静默换池。
        # ⚠️ 显式传入 pool=代码列表 时一律按 custom 走：调用方已经点名了标的，
        #    配置里的"来源"不能反过来把它的名单顶掉（2026-10-26 自检 S15 就是这么挂的）。
        mode = str(universe if universe is not None
                   else ("custom" if pool else signal_env.cget(cfg, "信号.标的池来源", "custom")))
        uni_obj = (uni.resolve_universe("custom", codes) if offline
                   else uni.resolve_universe(mode, codes, conn=conn))
        # 【2026-11-05】把**全市场名称表**喂进 uni_obj（只补不覆盖：已有的名称优先）。
        #   为什么必须补：`board_of(code, name)` 用 name 判 ST ⇒ ST 票涨跌停幅度 5%（不是 10%），
        #   而 ST 挡门在**第二段**（要等名称到手）⇒ name 空 ⇒ **ST 挡门失效 + 涨停幅度判错**。
        #   实查当天 run 278 行里 54 行 name 为空。uni_obj 原本只有 9 条内置名称 ⇒ 回退源几乎是空的。
        #   ⇒ 这里补上后，`uni_obj.name_of` 能查到全市场 ⇒ 下游 K 线采集与落库都拿到真名称。
        _all_names = uni.stock_names()
        if _all_names:
            uni_obj.names = {**_all_names, **uni_obj.names}
        # 准入硬过滤 · 第一段（代码类：北交所 / 科创板）：建池当场就剔，
        # 省得为注定要剔的票白占取数额度。ST 与高价要等行情（名称/收盘价），见第二段。
        uni_obj, uf = uni.filter_universe(uni_obj, code_only=True)
        codes = uni_obj.codes

        # 行情源优先级：配置里没写就用默认的 sina > tencent > eastmoney。
        order = qs.parse_source_order(
            source_order if source_order is not None
            else signal_env.cget(cfg, "信号.行情源优先级", ""))
        allow_fixture = signal_env.cget_bool(cfg, "信号.允许夹具回退", False)

        qset = qs.load_quotes(conn, day, codes, cache_dir=cache_dir, offline=offline,
                              refresh=refresh, max_symbols=max_symbols,
                              name_of=uni_obj.name_of, source_order=order,
                              allow_fixture=allow_fixture)
        # 准入硬过滤 · 第二段（高价：要用当日收盘价）：
        # 放在「取数之后、算因子之前」——打分/排名/候选/落库只见过滤后的池，
        # 不是只在展示层筛。拿不到当日收盘价的票不做高价判断（不猜）。
        def _close_of(c):
            for b in reversed(qset.bars.get(c) or []):
                if str(getattr(b, "date", "")) == day:
                    try:
                        return float(b.close)
                    except (TypeError, ValueError):
                        return None
            return None
        def _name_of(c):
            return qset.names.get(c) or uni_obj.name_of(c)
        uni_obj, uf = uni.filter_universe(uni_obj, price_of=_close_of, name_of=_name_of, out=uf)
        if len(uni_obj.codes) != len(qset.codes):
            qset = qset.subset(uni_obj.codes)
        codes = uni_obj.codes
        # 【2026-11-05 池口径】pool_intent_count = 本应取到：registry authority 经准入剔除
        #（北交所/科创板/ST/高价）后、进入取数阶段的只数。取数失败/停牌的票仍留在
        # `uni_obj.codes` 里，所以这个数不会跟着「取到多少」一起缩；universe_size 才是
        # 实际取到（qset.codes）。两者分开记，signal_health 才有不自我指涉的分母。
        # 注意：不能放在 filter_universe(price_of=...) 之前——那一刀依赖当日收盘价，
        # 属于「合法剔除」，提前算会把 11-02 的 21 只高价票误记成取数失败。
        pool_intent_count = len(codes)
        # 因子方向表：★与回测层调用同一个 fl.direction_map，禁止两处各算各的。
        # 历史事故：实盘漏传 dir_map → 永远走因子登记默认方向（纯反转），
        # 而回测走市场状态自适应 → 同一份因子两套口径、回测数字虚高。
        # 2026-10-23 审计：方向翻转（dir_bull/dir_bear 随大盘动量翻方向）降级为
        # 「待验证假设」——设计段与留出段反号已判过拟合，默认不再进生产信号，
        # direction_map 现在回退因子登记默认方向（停用不传 enable_flip）。
        idx_bars: Optional[Sequence[fl.Bar]] = index_bars
        if idx_bars is None and not offline:
            idx_bars = qs.fetch_index_bars(qs.INDEX_CODE, day, source_order=order)
        regime = fl.regime_of(idx_bars, day)
        dir_map = fl.direction_map(specs, idx_bars, day)
        flip_txt = ("方向翻转=停用（待验证假设：设计段/留出段反号判过拟合，"
                    "见 factor_lib.REGIME_FLIP_DEFAULT）")
        direction_note = ("因子方向：市场状态 %s（%s）；%s"
                          % (regime,
                             ("指数 %s 共 %d 根" % (qs.INDEX_CODE, len(idx_bars)))
                             if idx_bars else "无指数数据",
                             flip_txt))
        # 复权因子（2026-10-27）：因子窗口用 adj_factor 复权；成交/收益仍不复权。
        # 这是「主策略链路接入 adj_factor」的唯一入口——实盘与回测共用 build_rows。
        try:
            adj_map = astore.load_adj_factors_for(conn, list(qset.codes))
        except Exception:                      # 老库没有 adj_factor 表：如实降级并标注
            adj_map = {}
        adj_note = ("因子复权：adj_factor 覆盖 %d/%d 只（缺失按 1.0；"
                    "成交/收益仍用不复权真实价）"
                    % (len(adj_map), len(qset.codes)))
        if not adj_map:
            adj_note = ("因子复权：adj_factor 未就位（覆盖 0/%d），本次因子窗口仍是不复权价"
                        "——除权日可能产生假跳空" % len(qset.codes))
        source_note = "；".join(x for x in (
            qset.note or "",
            "标的池来源：" + uni_obj.summary(),
            uf.note(),
            "行情源优先级：" + " > ".join(s.split(":")[0] for s in order),
            direction_note,
            adj_note) if x)
        backfill_note = ("【backfill 事后回补】快照版本 %s；只用 ≤T 日数据重算，"
                         "与正常信号分开，不参与因子/参数评估（2026-10-23 甲方拍板）"
                         % (snapshot_version or "未标注")) if backfill else ""
        if backfill_note:
            source_note = (backfill_note + "；" + source_note) if source_note else backfill_note
        rows, factor_rows = build_rows(day, qset, specs, params_map, top_n,
                                       dir_map=dir_map, adj_map=adj_map)

        # ------------------------------------------------------------------
        # 【2026-11-06 甲方拍板 / 11-09 口径修正】**冰点期停荐**：全市场上涨占比 < FREEZE_UP_RATIO(30%)
        #   ⇒ 本次**不出票、不持仓**（组合侧只买 LONG_CANDIDATE ⇒ 没有 LONG 就自然空仓）。
        # 【为什么】此前系统**只有过滤层、没有择时层** ⇒ 等于「无条件每天出 10 只」。
        #   2026-11-06 实查：上涨占比 12.2%（❄️ 冰点期）、上证 -1.10% / 创业板 -3.96%，
        #   引擎照样出票 10 只 ⇒ 甲方 2026-10-12 定的「择时用情绪层」方向一直没落地。
        # 【口径 · 2026-11-09 任务 #51】**全市场上涨占比**（`data/market_breadth.json`）。
        #   11-06 首版用引擎池内 277 只去套 30% 这条全市场阈值，17 日回算证明
        #   两口径差 -30.8~+31.8pp、标定不出等效阈值 ⇒ 改回全市场，阈值不动。
        #   ⚠️ 快照不可用时 `decide_freeze` 会**显式回退池内并把原因写进 note**，
        #      这是降级状态、绝不静默；报告里能看出哪天用了旧口径。
        # 【阈值】30% = 冰点期上边界，与前端 regimeOfUpRatio 阈值链同源（见 decision_filter
        #   的 FREEZE_UP_RATIO 注释；verify_signals S21 读前端文件核对不漂）。
        # 【纪律】停荐**只改「谁进名单」**，不改任何模型参数（权重/阈值/top_n/持有期）、
        #   不进 config_fingerprint ⇒ param_guard 指纹不变。
        # ⚠️ 停荐时所有可交易票都留在 WATCH（**不标 filter_hit**：它们没被任何过滤规则剔）。
        if mb is None:
            _snap, _snap_reason = None, "market_breadth 模块不可用：" + MARKET_BREADTH_IMPORT_ERROR
        else:
            _snap, _snap_reason = mb.breadth_for_decision(day)
        stop_recommend, stop_up_ratio, breadth_label, stop_note = df.decide_freeze(
            rows, _snap, _snap_reason)
        if stop_recommend:
            print("[signal] " + stop_note)
        else:
            print("[signal] 冰点期闸门：%s，上涨占比 %.1f%% ≥ %.0f%% ⇒ 正常出票"
                  % (breadth_label, stop_up_ratio, df.FREEZE_UP_RATIO))
        # ⚠️ 口径标签**每条 run 都写**（不只停荐日）：否则「今天用了池内回退口径」
        #   在正常出票的日子里完全不留痕 ⇒ 事后无法从 note 还原哪天口径降级过。
        #   巡检可拿这句与 market_breadth.json 对拍（跨源，不是自证）。
        source_note = "；".join(
            x for x in (source_note, "【停荐口径】" + breadth_label) if x)
        # ⚠️ 真正的降级（把 LONG 改回 WATCH）**不在这里做** —— filter 模式的出票在后面，
        #   放在这里会被它覆盖 ⇒ 统一放到两个模式之后再做（见下方「冰点期停荐的统一降级」）。

        # ------------------------------------------------------------------
        # 决策模式（2026-11-05 甲方批准）：filter = 过滤剔除后按既有 rank 取前 N 只等权；top10 = 原有选股。
        # 纪律：本段只改「谁进名单」，**不改任何模型参数**（权重/阈值/top_n/持有期），
        # 也不进 config_fingerprint —— 所以 param_guard 指纹不变、干净段计时不需要归零。
        # filter 模式下 top10 结果原样另存为「影子 run」（is_shadow=1、不占决策位），
        # 供 accuracy/forward 独立读取；影子与过滤模式的收益在数据上按 run 隔离，绝不混算。
        # ------------------------------------------------------------------
        decision_mode = str(signal_env.cget(cfg, "信号.决策模式", "filter") or "filter").strip().lower()
        if decision_mode not in ("filter", "top10"):
            raise SignalError("信号.决策模式 只能是 filter 或 top10，实际：%r" % decision_mode)
        shadow_rows: Optional[List[Dict]] = None
        filter_summary: Dict = {}
        filter_note = ""
        if decision_mode == "filter":
            shadow_rows = copy.deepcopy(rows)          # 冻结 top10 原样，稍后单独落影子 run
            codes_all = [r["code"] for r in rows]
            pct_by_code = {r["code"]: r["pct_chg"] for r in rows}
            # 【2026-11-05 改默认值 True → False·fail-safe】默认值改为读**入库的常量**
            #   `decision_filter.TECH_FILTER_DEFAULT_ENABLED`（= False），不再写死 True。
            #   起因：config.yaml **不进版本库**（.gitignore:14）⇒ 万一配置被重建/丢失，
            #   原来的默认值 True 会让**技术分剔除自己悄悄回来** —— 而技术分已被
            #   reports/f09-recalib-20261105.md 判为「证据不足」并于 2026-11-05 由甲方批准关闭。
            #   ⇒ 缺配置时必须退回「已审核的状态」（技术分关闭），而不是退回一个证据不足的规则。
            #   ⚠️ 回滚技术分 = 改 config.yaml 的 enabled 改 true **且**把那个常量改回 True
            #   （口径文档 docs/决策模式说明.md 已入库，写明「技术分默认关闭」；断言 S20 守着）。
            tech_enabled = signal_env.cget_bool(
                cfg, "信号.过滤.技术分.enabled", df.TECH_FILTER_DEFAULT_ENABLED)
            tech = df.tech_scores(qset.bars, day, codes_all, pct_by_code) if tech_enabled else {}
            # PB：Python 信号链路当前没有 PB 数据源 → 传空 map。evaluate 会显式标
            # skipped_no_data，并把跳过情况写进 run 元数据 filter_skipped_json ——
            # F06 实际不生效，不能让它看起来生效。
            pb_by_code: Dict[str, Optional[float]] = {}
            filter_summary = df.evaluate(rows, tech, pb_by_code=pb_by_code,
                                         top_n=top_n, tech_enabled=tech_enabled)
            dropped_of = {d["code"]: "、".join(d["reasons"]) for d in filter_summary["dropped"]}
            selected_of = set(filter_summary["selected_codes"])
            for r in rows:
                if int(r.get("tradable") or 0) != 1:
                    r["filter_reason"] = None
                    r["filter_hit"] = 0
                    continue
                if r["code"] in dropped_of:
                    # 被过滤的不进决策：保持 WATCH（可交易但不选），并记命中原因。
                    r["signal_type"] = SIGNAL_WATCH
                    r["filter_reason"] = dropped_of[r["code"]]
                    r["filter_hit"] = 1
                elif r["code"] in selected_of:
                    # 过滤通过 + 既有 rank 前 N → 实际入选（等权，不做二次加权）。
                    r["signal_type"] = SIGNAL_LONG
                    r["filter_reason"] = None
                    r["filter_hit"] = 0
                else:
                    # 过滤通过但排名在 N 之外 → 不进决策名单（这是「前 N 只」，不是全池）。
                    r["signal_type"] = SIGNAL_WATCH
                    r["filter_reason"] = "过滤通过·排名未入选"
                    r["filter_hit"] = 0
            n_pb = len(pb_by_code)
            filter_note = (
                "决策模式=filter（过滤剔除后按既有 rank 取前 %d 只等权；"
                "被剔与排名 N 之外的不入选；"
                "4条规则阈值与台账一致：技术分<50(enabled=%s) / 涨幅≥7%% / 涨停·接近涨停 / PB>8；"
                "当日实际生效 %d 条：%s（PB 无数据源=skipped，技术分关闭=disabled_by_config））；"
                "池 %d → 剔除后剩余 %d → 实际入选 %d；剔除明细：%s；缺字段：%s；"
                "PB 数据源覆盖 %d/%d（F06 skipped_no_data，未生效）；"
                "持有期/成本沿用现有配置，不做任何参数改动"
                % (top_n, "true" if tech_enabled else "false",
                   filter_summary["rules_active"],
                   " / ".join(filter_summary["rules_active_names"]),
                   filter_summary["pool_size"], filter_summary["remaining"],
                   filter_summary["selected_count"],
                   " / ".join("%s %d" % (k, v) for k, v in filter_summary["counts"].items()),
                   " / ".join("%s %d" % (k, v) for k, v in filter_summary["missing"].items()),
                   n_pb, len(codes_all)))
            if filter_summary.get("warning"):
                filter_note += "；【告警】" + str(filter_summary["warning"])
            source_note = "；".join(x for x in (source_note, filter_note) if x)
            source_note = "[pool_thin] " + source_note if filter_summary.get("pool_thin") else source_note

        # 【2026-11-06】冰点期停荐的**统一降级**：放在两个决策模式（top10 / filter）**之后**，
        #   否则 filter 分支会在我判定之后又把 LONG 设回去（我第一版就踩了这个位置错误）。
        #   ⇒ 停荐时**没有任何 LONG_CANDIDATE** ⇒ 组合侧（只买 LONG_CANDIDATE）自然空仓。
        if stop_recommend:
            for r in rows:
                if int(r.get("tradable") or 0) != 1:
                    continue
                if r.get("signal_type") != SIGNAL_LONG:
                    continue
                r["signal_type"] = SIGNAL_WATCH
                r["filter_reason"] = "冰点期停荐"
                r["filter_hit"] = 0
            source_note = "；".join(x for x in (source_note, stop_note) if x)

        fingerprint = rows_fingerprint(rows)
        cprint = config_fingerprint(params_map, [s.name for s in specs],
                                    {"top_n": top_n, "hit_score": HIT_SCORE})
        snapshot = store.latest_data_snapshot(conn, day)
        snapshot_id = str(snapshot["snapshot_id"]) if snapshot is not None else None
        tag = ("dv-" + snapshot_id) if snapshot_id else ("dv-none:" + qset.fingerprint()[4:16])
        run_id = "sg-%s-%s" % (day.replace("-", ""), fingerprint[4:16])
        created_at = dt.datetime.now(CAPTURED_TZ).replace(microsecond=0).isoformat()

        meta = {
            "run_id": run_id, "trade_date": day, "created_at": created_at,
            "signal_version": signal_env.SIGNAL_VERSION,
            "data_snapshot_id": snapshot_id, "data_version_tag": tag,
            "data_source": qset.source, "is_realtime": 1 if qset.is_realtime else 0,
            "universe_size": len(qset.codes), "row_count": len(rows),
            "pool_intent_count": pool_intent_count,
            "fingerprint": fingerprint, "config_fingerprint": cprint,
            "as_of_policy": signal_env.AS_OF_POLICY,
            "universe_filter": uf.summary(),
            "universe_filter_json": uf.to_json(),
            "note": source_note or None,
            "backfill": 1 if backfill else 0,
            "snapshot_version": (str(snapshot_version) if snapshot_version
                                 else ("unspecified" if backfill else None)),
            "decision_mode": decision_mode,
            "is_shadow": 0,
            "shadow_of": None,
            "filter_counts_json": (json.dumps(filter_summary.get("counts"), ensure_ascii=False)
                                   if filter_summary else None),
            "filter_dropped_json": (json.dumps(filter_summary.get("dropped"), ensure_ascii=False)
                                    if filter_summary else None),
            "pool_remaining": filter_summary.get("remaining"),
            "pool_thin": (1 if filter_summary.get("pool_thin") else 0) if filter_summary else None,
            "filter_selected_count": filter_summary.get("selected_count"),
            "filter_rules_active": filter_summary.get("rules_active"),
            "selection_rule": filter_summary.get("selection_rule"),
            "filter_skipped_json": (
                json.dumps(filter_summary.get("skipped") or {}, ensure_ascii=False)
                if filter_summary else None),
        }
        for r in rows:
            r.update({"run_id": run_id, "trade_date": day, "signal_version": signal_env.SIGNAL_VERSION,
                      "data_version_tag": tag, "created_at": created_at})
            r.pop("_factor_values", None)
        for f in factor_rows:
            f.update({"run_id": run_id, "trade_date": day})

        run_id, reused = store.save_run(conn, meta, rows, factor_rows)
        decision_run_id = run_id
        # 当日行情快照（全池，约 300 行）：模拟盘「T+1 开盘成交」要靠它拿次日的 open。
        # 无条件写（不因 reused 跳过）—— 表是新加的，历史 run 当时还没这张表，
        # 重跑时正好把快照补齐；同一天后写覆盖先写，不会重复。
        store.save_quotes(conn, day, qset, run_id=run_id, source=qset.source)

        # 影子 run（只在 filter 模式）：把冻结 top10（5 日/成本 0.16%）原样落库。
        # fingerprint 加 shadow: 前缀，避免与「切回 top10 模式重跑」的决策 run 撞同一行；
        # is_shadow=1 由 store.save_run 兜底强制 is_decision=0，绝不占决策位。
        shadow_run_id = ""
        if decision_mode == "filter" and shadow_rows:
            for r in shadow_rows:
                r.pop("_factor_values", None)
                r["filter_reason"] = None      # 影子是 top10 口径，不带过滤剔除原因
                r["filter_hit"] = None
            s_fp = "shadow:" + rows_fingerprint(shadow_rows)
            s_id = "sg-%s-s%s" % (day.replace("-", ""),
                                  hashlib.md5(s_fp.encode("utf-8")).hexdigest()[:12])
            s_meta = dict(meta)
            s_meta.update({
                "run_id": s_id, "fingerprint": s_fp, "is_shadow": 1, "is_decision": 0,
                "decision_mode": "top10", "shadow_of": decision_run_id,
                "filter_counts_json": None, "filter_dropped_json": None,
                "pool_remaining": None, "pool_thin": None,
                "filter_selected_count": None, "filter_rules_active": None,
                "selection_rule": None, "filter_skipped_json": None,
                "note": ("【影子模型·只记录不决策】冻结 top10（模型 %s，5 日持有，成本 0.16%%）；"
                         "不参与决策、不计入过滤模式收益；原决策 run=%s"
                         % (signal_env.SIGNAL_VERSION, decision_run_id)),
            })
            s_factors = copy.deepcopy(factor_rows)
            for r in shadow_rows:
                r.update({"run_id": s_id, "trade_date": day,
                          "signal_version": signal_env.SIGNAL_VERSION,
                          "data_version_tag": tag, "created_at": created_at})
            for f in s_factors:
                f.update({"run_id": s_id, "trade_date": day})
            shadow_run_id, _ = store.save_run(conn, s_meta, shadow_rows, s_factors)
        if snapshot_id:
            store.link_data_snapshot(conn, "signal:" + day.replace("-", ""), snapshot_id,
                                     created_at, "信号层 %s 的名单" % signal_env.SIGNAL_VERSION)

        return SignalRunResult(
            run_id=decision_run_id, trade_date=day, reused=reused, data_source=qset.source,
            is_realtime=qset.is_realtime, origin=qset.origin, data_snapshot_id=snapshot_id,
            data_version_tag=tag, fingerprint=fingerprint, config_fingerprint=cprint,
            universe_size=len(qset.codes), rows=rows, quote_fingerprint=qset.fingerprint(),
            pool_intent_count=pool_intent_count,
            source_note=source_note, universe_source=uni_obj.source,
            source_order=",".join(s.split(":")[0] for s in order),
            regime=regime,
            direction_summary=",".join("%s=%s" % (k, "大" if v else "小")
                                       for k, v in sorted(dir_map.items())),
            universe_filter=uf.summary(),
            decision_mode=decision_mode, filter_summary=filter_summary,
            shadow_run_id=shadow_run_id)
    finally:
        conn.close()
