# -*- coding: utf-8 -*-
"""信号层 · 决策模式「过滤剔除后按 rank 取前 N 只等权」（2026-11-05 甲方批准的最小方案）。

背景（证据在 FACTOR-TRIAL-LEDGER.md §四/§六/§八）：
    m=133 个主检验里，历史上「声称通过」的只有 4 条，**全部是过滤层**（被剔组显著更差）：
      · F09 技术分 < 50          被剔组差 0.526pp（t=−7.50，**旧口径**；2026-11-05 重标 t=−3.07，按 m=133 不显著）
      · F03 当日涨幅 ≥ 7%        被剔组差 0.78pp （t=−4.42）
      · F02 涨停/接近涨停        被剔组差 0.87pp （t=−3.14）
      · F06 PB > 8               被剔组差 0.420pp（t=−2.90，**但无 PB 数据源，实际未生效**）
    而选股层 0 条通过。所以本模块只做「避开已知的坑」，**不声称能挑出会涨的票**：
    决策名单 = 当日可成交池经**配置启用的过滤**剔除后，按**既有 rank** 取前 `候选数量`（默认 10）只等权。
    （2026-11-05：技术分默认关闭 disabled_by_config；PB>8 无估值数据源 no_data_source；
      两者都写进 `filter_skipped_json`，`filter_rules_active` 记录当日实际生效条数。）
    注意：**不是「全池等权」** —— 被剔的票不进名单，过滤通过但排名在 N 之外的也不进名单。

三条纪律（写在代码里）：
  1. **不改模型参数**：4 因子权重/阈值/top_n/持有期一个字不动；
     本模块只做「剔除」，不做排序/加权，也不进 config_fingerprint。
  2. **阈值与台账一致，不许放宽**：MIN_TECH=50 / PCT_CAP=7.0 / PB_CAP=8.0；
     涨停判定沿用 td.limit_ratio（主板 10% / 创业板 20%），判定阈值留 0.3 点容差，
     与 UI 的 limitDetectOf 同口径（10 → 9.7 / 20 → 19.7）。
  3. **缺字段策略写死**（每一类都说明理由，见 MISSING_POLICY）：
       · 技术分算不出来（K 线不足）→ **保留**。不够 61 根 K 线是数据问题，
         不是「票差」的证据；误杀会把新上市/停牌复牌的票无理由剔掉。
       · 当日涨幅缺失 → **保留**。没有 pct 就无法判 F02/F03，按「不猜」处理。
       · PB 缺失 → **跳过（skipped_no_data），不是「生效」**。Python 信号链路当前
         **没有 PB 数据源**（覆盖率 0%），若按「缺字段剔除」会把整个池砍空 ——
         那等于用缺数据冒充结论。所以 F06 实际**不生效**，跳过情况写进
         run 元数据 `filter_skipped_json`，不能让它看起来生效。
       三类缺失都记进 missing 计数并写进 run 备注，供审计。

剩余池过少保护（写进代码，不是注释）：
    remaining < MIN_POOL(30) ⇒ 照常按「过滤后 rank 前 N 只」等权（不转现金、不改策略语义），
    但在 run 元数据里标 pool_thin=1、note 写「剩余池过少」并告警。
    为什么选「照常等权」而不是「转现金」：转现金也是一次决策，会改变被测策略的
    收益分布，让「过滤模式到底有没有用」这件事无法用同一口径衡量；
    这里要的是可测量的证据，不是临时的择时。剩余 0 只时 naturally 无候选，标 pool_empty。

本模块是纯函数：不读配置、不联网、不写库。落库/影子隔离在 signal_pipeline / signal_store。
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

MIN_TECH = 50.0          # F09 技术分下限（台账 mintech50）
PCT_CAP = 7.0            # F03 当日涨幅上限（%）
PB_CAP = 8.0             # F06 PB 上限
MIN_POOL = 30            # 剩余池保护阈值（<30 只 → pool_thin 告警）

#: 【2026-11-05 新增·唯一真源】技术分剔除的**默认开关状态 = 关闭**。
#:
#: 为什么要有这个常量（config.yaml 不进版本库 ⇒ 靠配置文件守不住）：
#:   config.yaml 被 .gitignore:14 忽略 ⇒ 万一它被重建/丢失，**只写在配置里的开关会自己消失**。
#:   而技术分（F09）在 2026-11-05 重标后 t=−3.07、按 m=133 **不显著**，
#:   甲方当天批准「默认关闭」（证据：reports/f09-recalib-20261105.md，口径 docs/决策模式说明.md）。
#:   ⇒ 缺配置时必须退回「**已审核的状态**」（关闭），而不是退回一个证据不足的规则。
#:
#: 用法：signal_pipeline 读配置时用它当**默认值**；verify_signals 的 S20 断言它必须是 False。
#:   ⇒ 三层保险：① 这个入库的常量 ② config.yaml 的 enabled（可覆盖，但只能往「开」覆盖，
#:     且要人工改 + 留痕）③ 口径文档（已入库，写明「技术分默认关闭」）。
#:   ⚠️ 回滚技术分 = 改 config.yaml 的 enabled 为 true **并**把本常量改回 True
#:     （两个入口都改，否则断言 S20 会红）。
TECH_FILTER_DEFAULT_ENABLED = False

#: 【2026-11-06 甲方拍板】**冰点期停荐阈值**（上涨占比，%）。
#:
#: 【为什么需要】这一层此前**根本不存在** ⇒ 系统只剩「过滤层」（剔掉差的），
#:   等于「无条件每天出 10 只」——2026-11-06 实查：上涨占比 **12.2%**、❄️ **冰点期**、
#:   上证 -1.10% / 创业板 -3.96%，引擎照样出票 10 只（runId sg-20261106-91727f0b49af）。
#:   而甲方 2026-10-12 就定过方向：「择时用情绪层（冰点 / 上涨占比 22% 停荐）」——
#:   **该方向至今没落地**，今天这一下才把它顶到台面上。
#:
#: 【口径 · 2026-11-09 已改】**全市场上涨占比**（`data/market_breadth.json` 快照），
#:   与前端 `regimeOfUpRatio` / `sentimentOf` 同源。
#:   ⚠️ 11-06 首版用的是**引擎池内 277 只**，与 30% 这条全市场阈值错配：
#:      回算 17 个配对交易日，两口径差 -30.8 ~ +31.8pp，全市场冰点日对应池内
#:      17.8%~47.3% ⇒ **标定不出等效阈值**（ISSUES #63）。甲方追问「用哪个合理」
#:      后定为全市场、阈值不动。
#:   ⚠️ 快照不可用 ⇒ `decide_freeze` **显式回退池内并在 note 写明**，绝不静默换口径。
#:      回退是降级状态，不是正常口径，报告里必须看得见。
#:
#: 【阈值 30% 的同源】30 = 「冰点期」的上边界，与前端 `ui/src/lib/regimeConfig.ts` 的
#:   `regimeOfUpRatio` 阈值链（<30 ⇒ freeze / <45 ⇒ repair / <60 ⇒ warm / <75 ⇒ hot）
#:   **同一组数**。⚠️ 跨语言没法 import ⇒ 由 `verify_signals` 的 **S21** 读前端文件核对
#:   这个 30 不漂（两处各写一份数 + 机器断言 = 唯一能防漂的做法）。
#:   ⚠️ 甲方 10-12 说的「22%」是当时的估读，11-06 拍板用**冰点期线 30%**（与档位链同源）。
FREEZE_UP_RATIO = 30.0


def decide_freeze(rows, snapshot=None, snapshot_reason=""):
    """冰点期停荐的**唯一判定函数**（2026-11-09 抽出，供 S21 做行为断言）。

    参数
      rows             : 当次信号行（回退时才用，取 tradable=1 的 pct_chg>0 占比）
      snapshot         : `market_breadth.load_breadth()` 的当日合格快照；None = 不可用
      snapshot_reason  : 快照不可用的原因，会**原样写进 note**（不许吞）

    返回 (stop: bool, ratio: float, source_label: str, note: str)

    ⚠️ 有快照时用全市场数，**完全不看 rows**；这样「池内 60% / 全市场 20%」
       这种两口径打架的日子会正确停荐，也是 S21 反证用例的立足点。
    ⚠️ note 必须含「冰点期停荐」—— 导出快照 / 线上 proxy / 前端三处共用这一句判据。
    """
    if snapshot is not None:
        ratio = float(snapshot["up_ratio"])
        label = "全市场 %d 只" % int(snapshot["total"])
        basis = "全市场上涨占比 %.1f%%" % ratio
    else:
        trad = [r for r in rows
                if int(r.get("tradable") or 0) == 1 and r.get("pct_chg") is not None]
        if not trad:
            return False, float("nan"), "无可交易票", ""
        ratio = sum(1 for r in trad if float(r["pct_chg"]) > 0) / len(trad) * 100.0
        label = "池内 %d 只（回退）" % len(trad)
        basis = ("池内上涨占比 %.1f%%【⚠️口径降级：全市场宽度快照不可用（%s），"
                 "本次按池内旧口径判，结果不可与全市场口径混算】"
                 % (ratio, snapshot_reason or "原因未登记"))
    stop = ratio < FREEZE_UP_RATIO
    note = ""
    if stop:
        note = ("【冰点期停荐】%s < %.0f%%（冰点期线，与前端档位链同源）"
                " ⇒ 本次不出票、不持仓（空仓）" % (basis, FREEZE_UP_RATIO))
    return stop, ratio, label, note


LIMIT_TOLERANCE = 0.3    # 与 UI limitDetectOf 一致：法定幅度 − 0.3

FILTER_TECH = "技术分<50"
FILTER_PCT = "当日涨幅≥7%"
FILTER_LIMIT = "涨停/接近涨停"
FILTER_PB = "PB>8"
FILTER_ORDER = (FILTER_TECH, FILTER_LIMIT, FILTER_PCT, FILTER_PB)

#: 缺字段策略（机器可读 + 人话理由）
MISSING_POLICY = {
    "技术分": "保留（K 线不足 61 根是数据问题，不是票差的证据）",
    "当日涨幅": "保留（缺 pct 无法判 F02/F03，不猜）",
    "PB": "跳过（skipped_no_data；Python 链路无 PB 数据源，F06 实际不生效）",
}


# ---------------------------------------------------------------------------
# 技术指标：与 ui/src/utils/indicators.ts + ui/src/lib/recommend.ts 同口径
# ---------------------------------------------------------------------------
def _sma(values: Sequence[float], n: int) -> List[Optional[float]]:
    out: List[Optional[float]] = [None] * len(values)
    total = 0.0
    for i, v in enumerate(values):
        total += v
        if i >= n:
            total -= values[i - n]
        if i >= n - 1:
            out[i] = total / float(n)
    return out


def _rsi(closes: Sequence[float], n: int = 14) -> List[Optional[float]]:
    """Wilder RSI，逐字复刻 indicators.ts 的 rsi()。"""
    out: List[Optional[float]] = [None] * len(closes)
    if len(closes) <= n:
        return out
    gain = loss = 0.0
    for i in range(1, n + 1):
        d = closes[i] - closes[i - 1]
        if d >= 0:
            gain += d
        else:
            loss -= d
    avg_g = gain / n
    avg_l = loss / n
    out[n] = 100.0 if avg_l == 0 else 100.0 - 100.0 / (1.0 + avg_g / avg_l)
    for i in range(n + 1, len(closes)):
        d = closes[i] - closes[i - 1]
        avg_g = (avg_g * (n - 1) + max(d, 0.0)) / n
        avg_l = (avg_l * (n - 1) + max(-d, 0.0)) / n
        out[i] = 100.0 if avg_l == 0 else 100.0 - 100.0 / (1.0 + avg_g / avg_l)
    return out


def _round_half_up(x: float) -> int:
    """JS Math.round 语义（.5 向上），不用 Python 的银行家舍入。"""
    return int(math.floor(float(x) + 0.5))


def _clamp(x: float, lo: float, hi: float) -> float:
    return lo if x < lo else (hi if x > hi else x)


def tech_signals(window: Sequence) -> Dict[str, Optional[float]]:
    """从「截至信号日」的 K 线窗口算 TechSignals 里用到的 5 项。

    window 必须是 <= 信号日 的 bar 序列（as-of 由调用方保证）。
    返回 rsi / ma_align / above_ma60 / chg60d / volume_surge；
    算不出的项为 None（缺字段策略见模块头）。
    """
    closes = [float(b.close) for b in window]
    n = len(closes)
    ma5, ma10, ma20, ma60 = (_sma(closes, k) for k in (5, 10, 20, 60))
    rsi = _rsi(closes, 14)
    ma_align = None
    above_ma60 = None
    chg60d = None
    volume_surge = None
    i = n - 1
    if n and None not in (ma5[i], ma10[i], ma20[i], ma60[i]):
        ma_align = bool(ma5[i] > ma10[i] > ma20[i] > ma60[i])
        above_ma60 = bool(closes[i] > ma60[i])
    if n >= 61 and closes[i - 60] > 0:
        chg60d = (closes[i] / closes[i - 60] - 1.0) * 100.0
    if n >= 6:
        avg_v = sum(float(b.volume or 0.0) for b in window[i - 5:i]) / 5.0
        if avg_v > 0:
            volume_surge = float(window[i].volume or 0.0) / avg_v
    return {"rsi": rsi[i] if i >= 0 else None, "ma_align": ma_align,
            "above_ma60": above_ma60, "chg60d": chg60d,
            "volume_surge": volume_surge}


# 13 条 IC 加权规则（R03/R04/R06/R08/R09/R10/R12/R13/R14/R15/R16/R17/R19）
TECH_RULES: Tuple[Tuple[str, str, float, float], ...] = (
    ("R03", "ma_align", -1, 0.133),
    ("R04", "above_ma60", -1, 0.136),
    ("R06", "rsi_40_60", -1, 0.033),
    ("R08", "rsi_60_75", -1, 0.112),
    ("R09", "rsi_gt80", -1, 0.085),
    ("R10", "rsi_lt25", 1, 0.023),
    ("R12", "chg_40_60", -1, 0.099),
    ("R13", "chg_gt60", -1, 0.120),
    ("R14", "chg_lt_neg20", 1, 0.042),
    ("R15", "vs_1_2_5", 1, 0.018),
    ("R16", "vs_2_5_3_5", -1, 0.054),
    ("R17", "vs_gt4", -1, 0.054),
    ("R19", "limit_up", -1, 0.089),
)


def _trigger(rule: str, s: Dict[str, Optional[float]],
             pct: Optional[float], limit_pct: float) -> int:
    if rule == "ma_align":
        return 1 if s.get("ma_align") is True else 0
    if rule == "above_ma60":
        return 1 if s.get("above_ma60") is True else 0
    rsi = s.get("rsi")
    if rule == "rsi_40_60":
        return 1 if rsi is not None and 40.0 <= rsi <= 60.0 else 0
    if rule == "rsi_60_75":
        return 1 if rsi is not None and 60.0 < rsi <= 75.0 else 0
    if rule == "rsi_gt80":
        return 1 if rsi is not None and rsi > 80.0 else 0
    if rule == "rsi_lt25":
        return 1 if rsi is not None and rsi < 25.0 else 0
    chg = s.get("chg60d")
    if rule == "chg_40_60":
        return 1 if chg is not None and 40.0 < chg <= 60.0 else 0
    if rule == "chg_gt60":
        return 1 if chg is not None and chg > 60.0 else 0
    if rule == "chg_lt_neg20":
        return 1 if chg is not None and chg < -20.0 else 0
    vs = s.get("volume_surge")
    if rule == "vs_1_2_5":
        return 1 if vs is not None and 1.0 <= vs <= 2.5 else 0
    if rule == "vs_2_5_3_5":
        return 1 if vs is not None and 2.5 < vs <= 3.5 else 0
    if rule == "vs_gt4":
        return 1 if vs is not None and vs > 4.0 else 0
    if rule == "limit_up":
        return 1 if pct is not None and pct >= limit_pct else 0
    return 0


def limit_detect(code: str, name: str = "") -> float:
    """涨跌停「判定」阈值（%）= 法定幅度 − 0.3，与 UI limitDetectOf 同口径。"""
    try:
        import tradability as td
    except ImportError:                                  # 以包方式导入时
        from . import tradability as td                 # type: ignore
    return td.limit_ratio(code, name) * 100.0 - LIMIT_TOLERANCE


def tech_composite(signals_by_code: Dict[str, Dict[str, Optional[float]]],
                   pct_by_code: Dict[str, Optional[float]],
                   limit_by_code: Optional[Dict[str, float]] = None) -> Dict[str, Optional[float]]:
    """复刻 techCompositeIC：50 + 50·clamp(Σ w·dir·(x−p)/σ, −1, 1)。

    p（poolPrev）= 该规则在**当日池**内的触发比例；σ=√(p(1−p))，σ=0 时跳过该项。
    股票集合 = signals_by_code 的键；pct 缺失的票在 R19 上按「未触发」处理。
    """
    codes = list(signals_by_code)
    if not codes:
        return {}
    xs: Dict[str, List[int]] = {}
    for code in codes:
        limit = (limit_by_code or {}).get(code)
        if limit is None:
            limit = limit_detect(code)
        xs[code] = [_trigger(r, signals_by_code[code], pct_by_code.get(code), limit)
                    for _rid, r, _sign, _w in TECH_RULES]
    prev = [sum(xs[c][i] for c in codes) / float(len(codes))
            for i in range(len(TECH_RULES))]
    out: Dict[str, Optional[float]] = {}
    for code in codes:
        comp = 0.0
        for i, (_rid, _r, sign, w) in enumerate(TECH_RULES):
            p = prev[i]
            sig = math.sqrt(p * (1.0 - p))
            if not sig > 0:
                continue
            comp += w * sign * (xs[code][i] - p) / sig
        out[code] = float(_round_half_up(_clamp(50.0 + 50.0 * _clamp(comp, -1.0, 1.0), 0.0, 100.0)))
    return out


def tech_scores(bars_by_code: Dict[str, Sequence], day: str,
                codes: Optional[Sequence[str]] = None,
                pct_by_code: Optional[Dict[str, Optional[float]]] = None) -> Dict[str, Optional[float]]:
    """成批算技术分（只保留 <= day 的 bar；K 线不足 → None）。"""
    use = list(codes if codes is not None else bars_by_code)
    sig: Dict[str, Dict[str, Optional[float]]] = {}
    for code in use:
        window = [b for b in (bars_by_code.get(code) or []) if str(getattr(b, "date", "")) <= day]
        if not window:
            continue
        sig[code] = tech_signals(window)
    pct = dict(pct_by_code or {})
    return tech_composite(sig, pct)


# ---------------------------------------------------------------------------
# 4 条过滤
# ---------------------------------------------------------------------------
def select_top(kept_rows: Sequence[Dict], top_n: int) -> List[Dict]:
    """过滤剔除后，按**既有 rank** 取前 top_n 只（rank 为空排最后，确定性排序）。

    这是「过滤后前 N 只等权」的唯一实现。被剔的不在 kept_rows；
    过滤通过但排名在 N 之外的也不入选。
    """
    ordered = sorted(
        kept_rows,
        key=lambda r: (r.get("rank") is None, r.get("rank") or 0, str(r.get("code"))),
    )
    return ordered[:max(0, int(top_n))]


def evaluate(rows: Sequence[Dict],
             tech: Dict[str, Optional[float]],
             pb_by_code: Optional[Dict[str, Optional[float]]] = None,
             min_pool: int = MIN_POOL,
             top_n: Optional[int] = None,
             tech_enabled: bool = True) -> Dict:
    """对「当日可成交池」跑 4 条过滤，返回保留/剔除/入选/计数/缺字段统计。

    rows：signal_row 的字典行（需有 code/name/tradable/pct_chg/rank）。
    tech：code -> 技术分（None = 算不出，按缺字段策略保留）。
    pb_by_code：code -> PB（None/缺失 = 跳过 skipped_no_data；F06 实际不生效）。
    top_n：过滤后按既有 rank 取前 N 只；None = 保留全部（仅诊断用）。
    """
    pb_map = dict(pb_by_code or {})
    pool = [r for r in rows if int(r.get("tradable") or 0) == 1]
    counts = {k: 0 for k in FILTER_ORDER}
    incremental = {k: 0 for k in FILTER_ORDER}
    missing = {"技术分": 0, "当日涨幅": 0, "PB": 0}
    kept: List[str] = []
    dropped: List[Dict] = []
    kept_rows: List[Dict] = []
    tech_of: Dict[str, Optional[float]] = {}
    pb_status: Dict[str, str] = {}
    skipped: Dict[str, str] = {}
    if not tech_enabled:
        # 键用「技术分」（与 MISSING_POLICY 同键），值区分「配置关闭」与 PB 的「无数据源」。
        # 配置关闭 ≠ 缺数据：不参与剔除、不计 missing，并在 skipped 里自证原因。
        skipped["技术分"] = "disabled_by_config"

    for r in pool:
        code = str(r["code"])
        name = str(r.get("name") or "")
        hits: List[str] = []
        score = tech.get(code) if tech_enabled else None
        if tech_enabled:
            tech_of[code] = score
            if score is None:
                missing["技术分"] += 1
            elif float(score) < MIN_TECH:
                hits.append(FILTER_TECH)

        pct = r.get("pct_chg")
        if pct is None:
            missing["当日涨幅"] += 1
        else:
            p = float(pct)
            if p >= limit_detect(code, name):
                hits.append(FILTER_LIMIT)
            if p >= PCT_CAP:
                hits.append(FILTER_PCT)

        pb = pb_map.get(code)
        if pb is None:
            missing["PB"] += 1
            pb_status[code] = "skipped_no_data"
        else:
            pb_status[code] = "ok"
            if float(pb) > PB_CAP:
                hits.append(FILTER_PB)

        ordered = [k for k in FILTER_ORDER if k in hits]
        for k in ordered:
            counts[k] += 1
        if ordered:
            incremental[ordered[0]] += 1
            dropped.append({"code": code, "name": name,
                            "pct_chg": round(float(pct), 4) if pct is not None else None,
                            "tech": score, "pb": pb, "reasons": ordered})
        else:
            kept.append(code)
            kept_rows.append(r)

    remaining = len(kept)
    selected = select_top(kept_rows, top_n) if top_n is not None else list(kept_rows)
    selected_codes = [str(r["code"]) for r in selected]
    if missing["PB"] > 0:
        skipped["PB"] = "no_data_source" if not pb_map else "partial_no_data"
    active = [k for k in FILTER_ORDER
              if (k != FILTER_TECH or tech_enabled)
              and (k != FILTER_PB or bool(pb_map))]
    skipped_counts = {"PB": missing["PB"]} if "PB" in skipped else {}
    if "技术分" in skipped:
        skipped_counts["技术分"] = len(pool)
    return {
        "pool_size": len(pool), "remaining": remaining,
        "kept": kept, "kept_rows": kept_rows, "dropped": dropped,
        "selected": selected, "selected_codes": selected_codes,
        "selected_count": len(selected_codes),
        "selection_rule": ("filter_then_rank_top_n" if top_n is not None else "filter_keep_all"),
        "top_n": int(top_n) if top_n is not None else None,
        "skipped": skipped,
        "skipped_counts": skipped_counts,
        "rules_active": len(active),
        "rules_active_names": active,
        "pb_status": pb_status,
        "counts": counts, "incremental": incremental, "missing": missing,
        "tech_scores": tech_of,
        "pool_thin": remaining < int(min_pool),
        "pool_empty": remaining == 0,
        "min_pool": int(min_pool),
        "warning": ("剩余 %d 只 < 保护阈值 %d：照常按前 N 只等权，标 pool_thin 并告警（不转现金）"
                    % (remaining, int(min_pool))) if remaining < int(min_pool) else "",
        "missing_policy": dict(MISSING_POLICY),
        "thresholds": {"min_tech": MIN_TECH, "pct_cap": PCT_CAP,
                       "pb_cap": PB_CAP, "limit_tolerance": LIMIT_TOLERANCE},
    }
