# -*- coding: utf-8 -*-
"""参数网格与样本外切分（grid-0.1.0）· 通用工具，**不含任何业务参数标定**。

这一层解决什么问题
------------------
「哪组参数更好」凭一次回测答不了：在同一段历史上把参数调到最好看，换一段时间
多半就不好看了（过拟合）。规矩的做法是把区间切成两段：

    train（前段）—— 用来挑参数；
    test （后段）—— 只用来验一次，挑参数的过程中**一眼都不许看**。

本模块只做工具，四步：
    1. 参数组合展开（确定性：参数名先 sorted，再 itertools.product）；
    2. 按**行数**把交易日切成 train / test；
    3. 每个组合只在 train 上跑一次 → 全表按 train 的 rank 指标降序；
    4. 最佳组合在 test 上**再跑一次**（只跑这一个），test 结果单独落库。

落库形态（表 param_grid_run，见 grid_schema.sql）：
    train 全表（每个组合一行）+ test 仅最佳行（其余行 test_* 列全 NULL）。
    ——「test 只被看了一次」这件事在库里看得见。

⚠️ 本批（第五批·批3）只建工具 + 单元测试（verify_grid.py），
   **不实际标定任何业务参数**。默认回测函数（default_backtest_fn）已接好，
   但本批不调用它跑真实网格；自检一律注入假回测函数，不联网、不动业务数据。

为什么必须确定性
----------------
「同输入两次运行输出逐位一致」是硬要求。所以这里不用 random、不依赖 dict/set
的迭代顺序、参数名先 sorted 定序、排序用 Python 的稳定排序。任何「顺序由哈希
或插入顺序碰巧决定」的写法都是 bug。

与既有模块的边界
----------------
· 指标名一律用**组合口径**的叫法：`win_rate_daily`，不是 `win_rate` ——
  后者在 signal_backtest_run 里是**逐笔**口径，同名两义早晚取错（批2 的教训）。
  为照顾规格字面，rank 入口同时接受 `win_rate` 这个写法并映射到 `win_rate_daily`。
· 参数值**全程保持原生类型**：从入参到落库走普通 dict + JSON，不经 pandas
  DataFrame —— 一经 DataFrame，int 会被 dtype 提升成 float，`hold_days=5`
  会悄悄变成 `5.0`。
· `import quant.grid` **不拉信号层重依赖**（default_backtest_fn 内部延迟 import），
  这一点由自检 G12 钉住。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import itertools
import json
import math
import os
import sqlite3
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

GRID_VERSION = "grid-0.2.0"

# 中国无夏令时，固定 +08:00（与 monitor_core / daily_snapshot 同一个口径）。
CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))

_HERE = os.path.dirname(os.path.abspath(__file__))

# ---------------------------------------------------------------------------
# TRIAL-LEDGER（2026-10-23 审计安全网 #2）：多重比较校正基数
# ---------------------------------------------------------------------------
# 「网格搜了多少组合」必须记下来，否则最优只是运气最好的那一组：
# 后续显著性检验用 trial_count 做 Bonferroni 基数（门槛 α/累计组合数）。
# 账本文件 append-only、人可读（markdown 表），同 grid_id 只记一次（幂等）。
TRIAL_LEDGER_PATH = os.path.join(
    os.path.dirname(os.path.dirname(_HERE)), "TRIAL-LEDGER.md")   # 仓根（_HERE=src/quant）

_TRIAL_LEDGER_HEADER = """# TRIAL-LEDGER · 参数试验账本（append-only）
每跑一次参数网格记一行：搜了多大空间、在哪个段、最佳是谁。
**用途：多重比较校正** —— 「最优组合」是在 N 个候选里挑出来的，
N 越大越可能是运气；显著性门槛必须除以这里的累计组合数（Bonferroni）。
本文件只许程序追加与人工补录，不许删改历史行。

| 时间 | grid_id | 组合数 | rank | train 区间 | test 区间 | 最佳参数 | train 值 | test 值 |
|---|---|---|---|---|---|---|---|---|
"""


def trial_count(path: str = TRIAL_LEDGER_PATH) -> int:
    """累计试验组合数（Bonferroni 基数）。文件不存在 = 还没做过网格 = 0。"""
    if not os.path.isfile(path):
        return 0
    try:
        with open(path, "rb") as f:
            text = f.read().decode("utf-8", "replace")
    except OSError:
        return 0
    n = 0
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("|") and not s.startswith("|:"):
            cells = [c.strip() for c in s.strip("|").split("|")]
            if len(cells) >= 3 and cells[2].isdigit():
                n += int(cells[2])
    return n


def append_trial_ledger(result: "GridResult", path: str = TRIAL_LEDGER_PATH) -> str:
    """把一次网格追加进 TRIAL-LEDGER（同 grid_id 幂等：已在账本里就跳过）。"""
    if os.path.isfile(path):
        with open(path, "rb") as f:
            if result.grid_id in f.read().decode("utf-8", "replace"):
                return "reused"
    else:
        with open(path, "wb") as f:
            f.write(_TRIAL_LEDGER_HEADER.encode("utf-8"))
    best = result.best()
    line = "| %s | %s | %d | %s | %s ~ %s | %s ~ %s | %s | %.6g | %.6g |\n" % (
        _now_iso(), result.grid_id, len(result.combos), result.rank_key,
        result.train_start, result.train_end, result.test_start, result.test_end,
        json.dumps(best.params, sort_keys=True, ensure_ascii=False) if best else "-",
        _nan(best.rank_value) if best else float("nan"),
        _nan(result.test_metrics.get(result.rank_key)) if result.test_metrics else float("nan"))
    with open(path, "ab") as f:
        f.write(line.encode("utf-8"))
    return "appended"

# 中国无夏令时，固定 +08:00（与 monitor_core / daily_snapshot 同一个口径）。
CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))

_HERE = os.path.dirname(os.path.abspath(__file__))

# ---------------------------------------------------------------------------
# 指标名
# ---------------------------------------------------------------------------
# 排序依据可选的三项（规格第 4 条）。一律用组合口径的名字。
RANK_KEYS: Tuple[str, ...] = ("sharpe", "annual_return", "win_rate_daily")
DEFAULT_RANK = "sharpe"

# 规格字面写的是 `win_rate`。本项目里 `win_rate` 已被**逐笔**口径占用
# （signal_backtest_run.win_rate），所以这里把它当**同义写法**接住，
# 映射到组合口径的 `win_rate_daily`。落库一律记规范名。
RANK_ALIASES: Dict[str, str] = {"win_rate": "win_rate_daily"}

# 九项指标里能落进「一行」的标量项。
# 九项 = equity（序列）+ 下面八项；equity 是逐日曲线，落不进单行，故不在列里。
SCALAR_METRIC_KEYS: Tuple[str, ...] = (
    "total_return",
    "annual_return",
    "max_drawdown",
    "sharpe",
    "win_rate_daily",
    "turnover_total",
    "turnover_annual",
    "n_days",
)

DEFAULT_TRAIN_FRAC = 0.7


class GridError(Exception):
    """网格层的用法/数据错误。不吞、不降级，直接冒到调用方。"""


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def _now_iso() -> str:
    return dt.datetime.now(CAPTURED_TZ).replace(microsecond=0).isoformat()


def _nan(v) -> float:
    """任何取不到 / 不是数 -> NaN（表示「数学上无定义」）。"""
    try:
        return float(v)
    except (TypeError, ValueError):
        return float("nan")


def _db_num(v):
    """NaN / ±inf → None（落库存 NULL）。与 metrics.nan_to_none 同一口径。"""
    f = _nan(v)
    return None if (math.isnan(f) or math.isinf(f)) else f


def _db_int(v):
    f = _nan(v)
    return None if math.isnan(f) else int(f)


def normalize_rank(rank: str) -> str:
    """把调用方给的 rank 名规范化：认同义写法，未知指标直接 raise。

    规格第 4 条：rank 可选 sharpe / annual_return / win_rate；未知指标名 raise。
    这里把 `win_rate` 映射到组合口径的规范名 `win_rate_daily`（见模块 docstring）。
    """
    key = str(rank).strip()
    key = RANK_ALIASES.get(key, key)
    if key not in RANK_KEYS:
        raise GridError(
            "未知的 rank 指标：%r（可选：%s；另接受同义写法 %s）"
            % (rank, " / ".join(RANK_KEYS), " / ".join(sorted(RANK_ALIASES))))
    return key


def param_names(params_grid: Mapping[str, Any]) -> List[str]:
    """参数名先 sorted —— 组合的遍历顺序由它定，这是确定性的第一步。"""
    return sorted(str(k) for k in params_grid)


def param_combos(params_grid: Mapping[str, Any]) -> List[Dict[str, Any]]:
    """把参数网格展开成组合列表（确定性遍历，无随机数）。

    params_grid 形如 {"top_n": [3, 5, 8], "hold_days": [5, 10, 20]}。
    参数名先 sorted，再 itertools.product，逐个组合构造 **普通 dict**；
    参数值**原样搬运**，不做任何类型转换（int 仍是 int）。

    边界：网格为空（无参数）→ 得到 1 个空组合 {}；
          某个参数的取值是空序列 → 得到 0 个组合（空表）。
    """
    names = param_names(params_grid)
    by_name = {str(k): v for k, v in params_grid.items()}
    for n in names:
        v = by_name[n]
        if isinstance(v, (str, bytes)) or not hasattr(v, "__iter__"):
            raise GridError(
                "参数 %s 的取值要写成「一串候选」（list/tuple），收到 %r" % (n, v))
    lists = [list(by_name[n]) for n in names]
    out: List[Dict[str, Any]] = []
    for combo in itertools.product(*lists):
        out.append({n: v for n, v in zip(names, combo)})
    return out


def split_days(days: Sequence[str], train_frac: float = DEFAULT_TRAIN_FRAC
               ) -> Tuple[List[str], List[str]]:
    """按行数切分：train = 前 int(train_frac × n) 行，test = 其余（规格第 2 条）。

    train_frac 不在开区间 (0,1) 内 → 直接 raise（含 0、1、负数、>1、NaN）。
    切完两段都不能为空：train 空了没法挑参数、test 空了没法验样本外，
    两种都 raise，不硬跑出一张没意义的表。

    ⚠️ 取整严格按规格字面用 `int(train_frac × n)`（= 向下取整）。
       这是 IEEE754 浮点的自然结果：例如 `0.29 × 100` 在双精度里是
       `28.999999999999996`，于是切出 28 行 train 而不是 29。**不做补偿** ——
       补偿（比如 round 或加 epsilon）会改变取整方向，比浮点抖动更危险。
    """
    frac_type = type(train_frac)
    if isinstance(train_frac, bool) or not isinstance(train_frac, (int, float)):
        raise GridError("train_frac 必须是数字（int/float），收到 %r（%s）—— "
                        "字符串之类的不悄悄转换。" % (train_frac, frac_type.__name__))
    frac = float(train_frac)
    if not (0.0 < frac < 1.0):
        raise GridError("train_frac 必须在开区间 (0,1) 内，收到 %r" % (train_frac,))
    seq = [str(d) for d in days]
    n = len(seq)
    if n == 0:
        raise GridError("交易日序列是空的：先确认区间内有开市日。")
    k = int(frac * n)
    if k <= 0:
        raise GridError(
            "train_frac=%.4f 在 %d 个交易日上切出 0 行 train（样本太少）。" % (frac, n))
    if k >= n:
        raise GridError(
            "train_frac=%.4f 在 %d 个交易日上切出 0 行 test（样本太少）。" % (frac, n))
    return seq[:k], seq[k:]


def trading_days(conn: sqlite3.Connection, start_date: str, end_date: str) -> List[str]:
    """区间内的开市日（升序）。

    直接复用信号层 `backtest_core.trading_days_between` —— 同一张日历表、
    同一个 exchange 常量，避免两处各写一份 SQL 之后口径漂移（延迟 import，
    免得 `import quant.grid` 就把信号层的依赖一起拉起来）。
    """
    from quant.signals.backtest_core import trading_days_between
    return trading_days_between(conn, start_date, end_date)


def default_backtest_fn(start_date: str, end_date: str,
                        params: Mapping[str, Any]) -> Dict[str, Any]:
    """默认回测函数 —— **已随短样本回测一起退役（任务卡 102 活1）**。

    以前这里延迟 import `quant.signals.backtest_core.run_backtest` 真跑一遍并落库。
    那条路现在不许走了：引擎对外回测只有一个入口
    `quant.signals.canonical_backtest.run_backtest`（借研究线引擎），而它的输入是
    「一只票 + 一个策略」，不是「一组参数」—— 把 params 硬映射成策略等于替调用方
    编策略，编出来的数没人认。

    所以本函数改成**明确报错**，把选择权交回给调用方：

        res = grid.run_grid(days, grid_params, backtest_fn=my_fn)

    其中 my_fn 内部用 canonical 入口（示例见 docs/交付_回测归一_20261020.md）。
    ★ 宁可当场报错，也不悄悄回落到退役引擎 —— 「两套引擎两个数」就是这么来的。
    """
    raise NotImplementedError(
        "参数网格的默认回测已退役（2026-10-20）：短样本回测不再作为回测引擎使用。"
        "请显式传 backtest_fn，并在其中调用 "
        "quant.signals.canonical_backtest.run_backtest（研究线引擎 + 滑点 + 复算）。")


def _pick_metrics(raw: Any) -> Dict[str, float]:
    """从回测函数返回的东西里取八项标量指标，取不到记 NaN（无定义）。

    接受两种返回：Mapping（dict）或带同名属性的对象（BacktestResult 是 dataclass）。
    ⚠️ **不做** `win_rate` → `win_rate_daily` 的兜底：本层只认组合口径。若回测函数
       只给了逐笔口径的 `win_rate`，那就是它没给组合口径胜率，记 NaN 才是诚实的。
    """
    out: Dict[str, float] = {}
    for key in SCALAR_METRIC_KEYS:
        if isinstance(raw, Mapping):
            out[key] = _nan(raw.get(key))
        else:
            out[key] = _nan(getattr(raw, key, None))
    return out


def _sort_key(value: float) -> Tuple[bool, float]:
    """降序排序的键：NaN（无定义）永远排最后，不冒充最大值。"""
    f = _nan(value)
    if math.isnan(f):
        return (True, 0.0)
    return (False, -f)


def _grid_id(days: Sequence[str], params_grid: Mapping[str, Any],
             train_frac: float, rank_key: str) -> str:
    """grid_id = 输入指纹（确定性）。同输入必然同 id，库里据此复用不新增。

    指纹含：版本号 / 整个交易日序列 / train_frac / rank 规范名 / 参数网格（参数名 sorted）。
    行情或日历补齐导致交易日序列变了 → 就是另一个输入 → 另一个 id，不会误复用。
    """
    payload = {
        "version": GRID_VERSION,
        "days": [str(d) for d in days],
        "train_frac": repr(_nan(train_frac)),
        "rank_key": rank_key,
        "grid": {n: list(params_grid[n]) for n in param_names(params_grid)},
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
    digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:12]
    seq = [str(d) for d in days]
    return "pg-%s-%s-%s" % (seq[0], seq[-1], digest)


# ---------------------------------------------------------------------------
# 结果结构
# ---------------------------------------------------------------------------
@dataclass
class GridRow:
    """一个参数组合的结果。

    `test` **只有最佳行有值**：其余组合压根没在 test 上跑过（样本外只被看一次），
    用空 dict 表示「没跑」—— 这与「跑了但指标无定义（NaN）」是两件事，不能混。
    """

    index: int                                   # 组合序号（0 起，按 sorted(参数名)+product）
    params: Dict[str, Any]                       # 该组合的参数（原生类型）
    rank_value: float = float("nan")             # train 上 rank 指标的取值（排序依据）
    train: Dict[str, float] = field(default_factory=dict)   # 八项标量指标
    test: Dict[str, float] = field(default_factory=dict)    # 八项标量指标（仅最佳行；其余为空）


@dataclass
class GridResult:
    """一次网格运行的结果（含 train 全表 + 最佳行的 test）。

    `reused` 是**过程信息**（本次是否命中库里已有的 grid_id），不是计算结果；
    比较「两次运行结果是否一致」时应看 combos / best_index / test_metrics 等字段。
    """

    grid_id: str
    rank_key: str
    train_frac: float
    train_start: str = ""
    train_end: str = ""
    test_start: str = ""
    test_end: str = ""
    n_days: int = 0
    n_train: int = 0
    n_test: int = 0
    combos: List[GridRow] = field(default_factory=list)
    best_index: int = -1
    test_metrics: Dict[str, float] = field(default_factory=dict)
    reused: bool = False
    note: str = ""
    ledger_status: str = ""        # TRIAL-LEDGER 记账状态：appended / reused / ""
    grid_version: str = GRID_VERSION

    def best(self) -> Optional[GridRow]:
        for row in self.combos:
            if row.index == self.best_index:
                return row
        return None

    def brief(self) -> str:
        best = self.best()
        return ("网格 %s：%d 个组合，train %s~%s（%d 日）→ test %s~%s（%d 日）；"
                "按 %s 挑出的最佳是 #%d %s（train %.4f）"
                % (self.grid_id, len(self.combos), self.train_start, self.train_end,
                   self.n_train, self.test_start, self.test_end, self.n_test,
                   self.rank_key, self.best_index,
                   json.dumps(best.params, sort_keys=True, ensure_ascii=False) if best else "-",
                   _nan(best.rank_value) if best else float("nan")))


# ---------------------------------------------------------------------------
# 主线
# ---------------------------------------------------------------------------
def run_grid(days: Sequence[str],
             params_grid: Mapping[str, Any],
             *,
             train_frac: float = DEFAULT_TRAIN_FRAC,
             rank: str = DEFAULT_RANK,
             backtest_fn: Optional[Callable[[str, str, Mapping[str, Any]], Any]] = None,
             conn: Optional[sqlite3.Connection] = None,
             note: str = "") -> GridResult:
    """跑一次参数网格（train 挑参数 + test 验一次）。

    参数
    ----
    days        ：交易日序列（升序）。可用 `trading_days(conn, start, end)` 取。
    params_grid ：参数网格，形如 {"top_n": [3, 5, 8], "hold_days": [5, 10, 20]}。
    train_frac  ：train 占的比例，必须落在开区间 (0,1)，否则 raise。
    rank        ：排序依据，sharpe / annual_return / win_rate（= win_rate_daily）；
                  未知名字 raise。
    backtest_fn ：回测函数 `f(start, end, params) -> 指标`；不传就用
                  default_backtest_fn（真跑信号层回测并落库）。
    conn        ：传了才落库。库里已有同 grid_id → **整行复用**（不重跑、不改任何行）。

    返回 GridResult。落库路径下，返回值统一从库里读回（首次与复用同一条路径），
    保证两次运行的返回对象逐位一致（`reused` 除外，那是过程信息）。
    """
    rank_key = normalize_rank(rank)
    train_days, test_days = split_days(days, train_frac)
    combos = param_combos(params_grid)
    fn = backtest_fn if backtest_fn is not None else default_backtest_fn

    gid = _grid_id(days, params_grid, train_frac, rank_key)

    if conn is not None:
        existing = load_grid(conn, gid)
        if existing is not None:
            try:
                existing.ledger_status = append_trial_ledger(existing)
            except Exception:                   # noqa: BLE001
                pass
            return existing          # 同输入重跑：整行复用，一个字节都不改

    train_start, train_end = train_days[0], train_days[-1]
    test_start, test_end = test_days[0], test_days[-1]

    rows: List[GridRow] = []
    for i, combo in enumerate(combos):
        # 每个组合只在 train 上跑。回测函数抛异常就让它冒出去 ——
        # 「这个组合跑不出来」是事实，静默记 NaN 会把它伪装成「指标无定义」。
        raw = fn(train_start, train_end, dict(combo))
        row = GridRow(index=i, params=dict(combo), train=_pick_metrics(raw))
        row.rank_value = _nan(row.train.get(rank_key))
        rows.append(row)

    # 全表按 train 的 rank 指标降序；NaN 排最后；同分保持组合原顺序（稳定排序）。
    rows.sort(key=lambda r: _sort_key(r.rank_value))

    if not rows:
        raise GridError("参数网格展开后一个组合都没有（某个参数的候选是空序列？）。")
    best = rows[0]
    if math.isnan(_nan(best.rank_value)):
        raise GridError(
            "全部 %d 个组合在 train 上的 %s 都无定义（NaN），选不出最佳组合："
            "换个 rank 指标，或先确认回测结果本身有没有算出来。" % (len(rows), rank_key))

    # 最佳组合在 test 上**再跑一次**（只跑这一个，样本外只被看这一次）。
    test_raw = fn(test_start, test_end, dict(best.params))
    best.test = _pick_metrics(test_raw)

    result = GridResult(
        grid_id=gid, rank_key=rank_key, train_frac=_nan(train_frac),
        train_start=train_start, train_end=train_end,
        test_start=test_start, test_end=test_end,
        n_days=len(train_days) + len(test_days),
        n_train=len(train_days), n_test=len(test_days),
        combos=rows, best_index=best.index,
        test_metrics=dict(best.test), note=note or "",
    )

    # 【2026-10-26 巡检 #18「参数网格不落库」】
    # 原来 conn=None 就**静默跳过**落库：账本里记了"我搜了 N 个组合"，
    # 而每个组合在 train/test 上分别是什么样，一条都没留 —— 事后只能看见
    # "最佳是这一组"，无法复核它是不是运气、也无法重算校正门槛。
    # 现在：不落库要出声。没 conn 就明确告诉调用方"这次只有账本、没有明细"。
    if conn is not None:
        save_grid(conn, result)
        back = load_grid(conn, gid)      # 与复用路径走同一条读回逻辑
        if back is not None:
            result = back
    else:
        result.ledger_status = getattr(result, "ledger_status", "")
        result.note = (result.note + "；" if result.note else "") + (
            "未落库（conn=None）：本次只有 TRIAL-LEDGER 一行汇总，"
            "逐组合的 train/test 明细没有留存，事后无法复核排序是否靠运气")
    # TRIAL-LEDGER：无论是否落库/复用，都保证账本里有一行（同 grid_id 幂等）。
    # 记账失败不吞结果（工具故障 ≠ 数据异常），只带 note。
    try:
        result.ledger_status = append_trial_ledger(result)
    except Exception as exc:                    # noqa: BLE001
        result.note = (result.note + "；TRIAL-LEDGER 记账失败 %s: %s"
                       % (type(exc).__name__, exc)).strip("；")
    return result


# ---------------------------------------------------------------------------
# 落库
# ---------------------------------------------------------------------------
_COLUMNS: Tuple[str, ...] = (
    ("grid_id", "combo_index", "rank_order", "is_best", "params_json", "rank_key",
     "rank_value", "train_frac", "train_start", "train_end", "test_start", "test_end",
     "n_days", "n_train", "n_test", "created_at", "grid_version")
    + tuple("train_" + k for k in SCALAR_METRIC_KEYS)
    + tuple("test_" + k for k in SCALAR_METRIC_KEYS)
    + ("note",)
)


def schema_path() -> str:
    return os.path.join(_HERE, "grid_schema.sql")


def init_schema(conn: sqlite3.Connection) -> None:
    """建 param_grid_run（IF NOT EXISTS，幂等，不动任何既有表）。"""
    with open(schema_path(), encoding="utf-8") as fh:
        conn.executescript(fh.read())
    conn.commit()


def find_grid(conn: sqlite3.Connection, grid_id: str) -> Optional[sqlite3.Row]:
    return conn.execute("SELECT * FROM param_grid_run WHERE grid_id = ? LIMIT 1",
                        (str(grid_id),)).fetchone()


def save_grid(conn: sqlite3.Connection, result: GridResult) -> int:
    """把一次网格结果落库（train 全表 + 最佳行的 test）。返回写入行数。

    只在 grid_id 不存在时调用（run_grid 已先查过）；这里不做覆盖式写入 ——
    与 signal_backtest_run 的纪律一致：同输入重跑只复用，不改既有行。
    """
    created = _now_iso()
    payload: List[Tuple] = []
    # result.combos 已经按 train 的 rank 指标降序排好；enumerate 的下标就是名次。
    for rank_order, row in enumerate(result.combos):
        vals: List[Any] = [
            result.grid_id, int(row.index), int(rank_order),
            1 if row.index == result.best_index else 0,
            json.dumps(row.params, sort_keys=True, ensure_ascii=False, default=str),
            result.rank_key, _db_num(row.rank_value),
            _db_num(result.train_frac), result.train_start, result.train_end,
            (result.test_start or None), (result.test_end or None),
            int(result.n_days), int(result.n_train), int(result.n_test),
            created, result.grid_version,
        ]
        for k in SCALAR_METRIC_KEYS:
            vals.append(_db_int(row.train.get(k)) if k == "n_days"
                        else _db_num(row.train.get(k)))
        for k in SCALAR_METRIC_KEYS:
            vals.append(_db_int(row.test.get(k)) if k == "n_days"
                        else _db_num(row.test.get(k)))
        vals.append(result.note or None)
        payload.append(tuple(vals))

    sql = "INSERT INTO param_grid_run (%s) VALUES (%s)" % (
        ", ".join(_COLUMNS), ", ".join("?" * len(_COLUMNS)))
    conn.executemany(sql, payload)
    conn.commit()
    return len(payload)


def load_grid(conn: sqlite3.Connection, grid_id: str) -> Optional[GridResult]:
    """从库里读回一次网格结果（run_grid 的复用路径与落库后返回都走这里）。

    读法按 rank_order —— 与内存里排好序的 combos **同一个顺序**，
    这样「首次算出来的结果」与「事后读回来的结果」逐位一致（自检 G7 钉住）。
    combo_index 是参数组合的固定序号、rank_order 是名次，两者都要留着。
    """
    rows = conn.execute(
        "SELECT * FROM param_grid_run WHERE grid_id = ? ORDER BY rank_order",
        (str(grid_id),)).fetchall()
    if not rows:
        return None
    head = rows[0]
    res = GridResult(
        grid_id=str(head["grid_id"]),
        rank_key=str(head["rank_key"]),
        train_frac=float(head["train_frac"]),
        train_start=str(head["train_start"]),
        train_end=str(head["train_end"]),
        test_start=str(head["test_start"] or ""),
        test_end=str(head["test_end"] or ""),
        n_days=int(head["n_days"]),
        n_train=int(head["n_train"]),
        n_test=int(head["n_test"]),
        grid_version=str(head["grid_version"]),
        note=str(head["note"] or ""),
        reused=True,
    )
    for r in rows:
        is_best = int(r["is_best"]) == 1
        row = GridRow(
            index=int(r["combo_index"]),
            params=json.loads(r["params_json"]),
            rank_value=_nan(r["rank_value"]),
            train={k: _nan(r["train_" + k]) for k in SCALAR_METRIC_KEYS},
            # 非最佳行的 test 列在库里全是 NULL，读回时给空 dict（= 没跑过 test），
            # 不能给「全 NaN」（= 跑过但指标无定义）—— 两种情况意思不同。
            test=({k: _nan(r["test_" + k]) for k in SCALAR_METRIC_KEYS} if is_best else {}),
        )
        res.combos.append(row)
        if int(r["is_best"]) == 1:
            res.best_index = row.index
    best = res.best()
    if best is not None:
        res.test_metrics = dict(best.test)
    return res


# ---------------------------------------------------------------------------
# Walk-forward（2026-10-23 审计整改：别只切一次 design/holdout）
# 与 deflated 显著性（TRIAL-LEDGER 的 trial_count 做多重比较校正）
# ---------------------------------------------------------------------------

def walk_forward_splits(days: Sequence[str], n_folds: int = 4,
                        min_train: int = 120) -> list:
    """滚动切分：把 days 均分 n_folds 份测试窗，测试窗之前全部历史做训练窗。

    返回 [(train_days, test_days), ...]（时间升序，前折训练短、后折长——
    真实的「滚动再训练」形态，不是一次切分的偶然性游戏）。
    不够分（每天总数 < n_folds×2 或任一测试窗 < 5 天）→ ValueError。
    """
    days = list(days)
    n = len(days)
    if n_folds < 2 or n < (n_folds + 1) * 5:
        raise ValueError("walk-forward 至少要 %d×5 天（%d 折），收到 %d 天"
                         % (n_folds + 1, n_folds, n))
    size = n // (n_folds + 1)
    out = []
    for i in range(1, n_folds + 1):
        test = days[i * size:(i + 1) * size] if i < n_folds else days[i * size:]
        train = days[:i * size]
        if len(train) < min_train or len(test) < 5:
            raise ValueError("第 %d 折训练 %d 天（最少 %d）/ 测试 %d 天（最少 5）不够"
                             % (i, len(train), min_train, len(test)))
        out.append((train, test))
    return out


def deflated_threshold(alpha: float = 0.05,
                       trials: Optional[int] = None,
                       path: str = TRIAL_LEDGER_PATH) -> Dict[str, float]:
    """Bonferroni 校正后的显著门槛：试得越多，能信的 |t| 越高。

    t_required = Φ^{-1}(1 − alpha / (2 × K))，K = TRIAL-LEDGER 累计组合数
    （K=0 时按 1 处理，即不做校正）。返回 {"trials", "alpha", "t_required"}。
    """
    k = max(1, int(trials if trials is not None else trial_count(path)))
    # 正态分位数：Acklam 近似的精简版足够（两位小数精度），不引 statsmodels
    p = 1.0 - alpha / (2.0 * k)
    # 复用 statistics.NormalDist（标准库，无新依赖）
    from statistics import NormalDist
    z = NormalDist().inv_cdf(p)
    return {"trials": k, "alpha": alpha, "t_required": round(z, 3)}


def deflated_verdict(t_value: Optional[float], alpha: float = 0.05,
                     trials: Optional[int] = None) -> Dict:
    """给一个观测 t 值出「过校正后还显不显著」的裁决（网格选参必过这道）。"""
    th = deflated_threshold(alpha=alpha, trials=trials)
    ok = t_value is not None and abs(t_value) >= th["t_required"]
    return {**th, "observed_t": t_value,
            "verdict": ("显著（过 Bonferroni 校正，|t|≥%.2f）" % th["t_required"])
            if ok else
            ("不显著：试了 %d 组之后，|t|=%.2f 过不了 %.2f 的门槛——最优可能只是运气"
             % (th["trials"], abs(t_value or 0.0), th["t_required"]))}


# ---------------------------------------------------------------------------
# 命令行（2026-10-26 巡检 #18）：看得见网格账本与库的缺口
# ---------------------------------------------------------------------------
# 【刻意不提供"一键跑网格"】`default_backtest_fn` 已经退役，原因是
# 「params → 策略」这个映射一旦由框架替调用方编，出来的数没人认（另一套引擎两个数）。
# 所以这里只做两件事：看账本、看缺口。真要跑，调用方自己传 backtest_fn，
# 那才能说清"这个网格到底在测什么策略"。
def _main(argv=None) -> int:
    import argparse
    import os as _os

    ap = argparse.ArgumentParser(
        prog="python -m quant.grid",
        description="参数网格账本：看历史试验、看账本与库的缺口")
    ap.add_argument("--list", action="store_true", help="列出库里已落库的网格")
    ap.add_argument("--show", default="", help="看某个 grid_id 的逐组合明细")
    ap.add_argument("--ledger", action="store_true", help="看 TRIAL-LEDGER 累计与缺口")
    ap.add_argument("--db", default=None, help="库路径，默认 data/quant_data.db")
    a = ap.parse_args(argv)

    root = _os.path.dirname(_os.path.dirname(_os.path.dirname(
        _os.path.abspath(__file__))))
    db = a.db or _os.path.join(root, "data", "quant_data.db")
    conn = sqlite3.connect(db) if _os.path.isfile(db) else None
    if conn is not None:
        init_schema(conn)
    try:
        if a.show:
            loaded = load_grid(conn, a.show) if conn is not None else None
            if loaded is None:
                print("库里没有 %s 的明细。" % a.show)
                return 2
            print("grid_id  : %s" % loaded.grid_id)
            print("区间     : train %s~%s / test %s~%s"
                  % (loaded.train_start, loaded.train_end,
                     loaded.test_start, loaded.test_end))
            print("%-4s %-6s %-10s %-10s %s"
                  % ("#", "rank", "train", "test", "params"))
            for c in loaded.combos:
                print("%-4d %-6d %-10s %-10s %s"
                      % (c.index, c.rank_order,
                         _fmt_metric(c.train, loaded.rank_key),
                         _fmt_metric(c.test, loaded.rank_key),
                         c.params))
            return 0

        if a.ledger or not a.list:
            m = trial_count()
            print("TRIAL-LEDGER 累计组合数 m = %d" % m)
            rows = _ledger_rows()
            n_db = 0
            if conn is not None:
                n_db = conn.execute(
                    "SELECT COUNT(DISTINCT grid_id) FROM param_grid_run").fetchone()[0]
            print("param_grid_run 里的 grid_id 数 = %d" % n_db)
            missing = [r for r in rows if conn is not None and not find_grid(conn, r[0])]
            if missing:
                print("")
                print("⚠ %d 次试验在账本里记了，但逐组合明细没落库：" % len(missing))
                for gid, cnt in missing[:10]:
                    print("    %s · %d 个组合" % (gid, cnt))
                print("  ⇒ 这些只剩「最佳是哪一组」，无法复核它是不是运气。")
                print("     从 2026-10-26 起，run_grid(conn=...) 才会落明细；")
                print("     没给 conn 时 note 会写明「未落库」，不再静默。")
            if a.ledger:
                return 0

        if a.list and conn is not None:
            print("")
            print("%-46s %-8s %-6s %s" % ("grid_id", "组合数", "best", "created_at"))
            for r in conn.execute(
                    "SELECT grid_id, COUNT(*) n, MIN(is_best) , MAX(created_at) "
                    "FROM param_grid_run GROUP BY grid_id ORDER BY MAX(created_at) DESC"):
                print("%-46s %-8d %-6s %s"
                      % (str(r[0])[:46], int(r[1]), "有" if r[2] == 1 else "-",
                         str(r[3])[:19]))
        return 0
    finally:
        if conn is not None:
            conn.close()


def _fmt_metric(m: Mapping[str, Any], key: str) -> str:
    try:
        v = m.get(key)
        return "-" if v is None else ("%.4f" % float(v))
    except (TypeError, ValueError):
        return "-"


def _ledger_rows() -> list:
    """TRIAL-LEDGER 里的 (grid_id, 组合数)。只读，不重算 m。"""
    import os as _os
    if not _os.path.isfile(TRIAL_LEDGER_PATH):
        return []
    with open(TRIAL_LEDGER_PATH, "rb") as f:
        text = f.read().decode("utf-8", "replace")
    out = []
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("|") and not s.startswith("|:"):
            cells = [c.strip() for c in s.strip("|").split("|")]
            if len(cells) >= 3 and cells[2].isdigit():
                out.append((cells[1], int(cells[2])))
    return out


if __name__ == "__main__":
    raise SystemExit(_main())
