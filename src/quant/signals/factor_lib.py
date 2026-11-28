# -*- coding: utf-8 -*-
"""信号层 · 因子框架（登记式，可插拔）。

新增一个因子只要三步，主流程一行都不用改：
  1. 写一个 compute(窗口K线, 参数) -> float | None 的函数。
     「窗口K线」是已经切到 as-of 当天的列表，函数里只能从尾巴往前数，
     拿不到未来的 K 线——切片由 slice_as_of() 负责，越界会直接抛 FutureDataError。
  2. 用 register(FactorSpec(...)) 登记它（见本文件末尾的四个默认因子）。
  3. 需要在 signal_row 里有专用列，就在 FactorSpec.column 里写列名，
     建库时 signal_store.ensure_factor_columns() 会自动补列。

as-of 纪律不是靠注释，而是靠 ensure_as_of() / slice_as_of() 里的硬断言：
只要有一条晚于 as-of 的 K 线混进来，立刻抛错，绝不静默忽略。

抛出的 FutureDataError 全项目只有一份定义（quant.core.timing_guard），
本文件 import 的是同一个类对象，契约原文见 docs/时序契约_as-of与T加1.md。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional, Sequence, Tuple

TRADING_DAYS_PER_YEAR = 244.0     # 年化用的交易日数（A 股惯例）


# FutureDataError 的**唯一一份定义**在 quant.core.timing_guard（第三批·时序哨兵）。
# 这里刻意 import 同一个对象，而不是在本文件里再 class 一个：
# 同一个错误有两个异常类的话，调用方写 `except factor_lib.FutureDataError`
# 就会漏接别处（守卫 / 回测 / 模拟盘）抛出来的那个。
# 自检 timing-selfcheck T4 用 `fl.FutureDataError is tg.FutureDataError` 钉住这件事。
try:                                      # 常规：各层 ensure_paths() 已把 src 挂上
    from quant.core.timing_guard import FutureDataError
except ImportError:                       # 兜底：直接按本文件位置把 src 挂上再试一次
    import os as _os
    import sys as _sys
    _SRC_DIR = _os.path.dirname(_os.path.dirname(_os.path.dirname(
        _os.path.abspath(__file__))))
    if _SRC_DIR not in _sys.path:
        _sys.path.append(_SRC_DIR)
    from quant.core.timing_guard import FutureDataError    # noqa: F401


class Bar:
    """一根日线。价格单位：元；volume/amount 按数据源原样（股 / 元）。"""

    __slots__ = ("date", "open", "high", "low", "close", "volume", "amount", "name")

    def __init__(self, date, open, high, low, close, volume, amount, name=""):
        self.date = str(date)
        self.open = float(open)
        self.high = float(high)
        self.low = float(low)
        self.close = float(close)
        self.volume = float(volume or 0.0)
        self.amount = float(amount or 0.0)
        self.name = name or ""

    def as_dict(self) -> dict:
        return {"date": self.date, "open": self.open, "high": self.high, "low": self.low,
                "close": self.close, "volume": self.volume, "amount": self.amount,
                "name": self.name}

    @classmethod
    def from_dict(cls, d: dict) -> "Bar":
        return cls(d["date"], d["open"], d["high"], d["low"], d["close"],
                   d.get("volume", 0.0), d.get("amount", 0.0), d.get("name", ""))

    def __repr__(self) -> str:  # pragma: no cover - 只为排错时好读
        return "Bar(%s close=%.2f)" % (self.date, self.close)


def make_adj_window(window: Sequence[Bar],
                   fac_map: Optional[Dict[str, float]]) -> List[Bar]:
    """按 adj_factor 把窗口里的价格（开/高/低/收）除权调整为可比序列。

    · fac_map：{date: factor}（来自 adj_factor 表）；缺失日期按 1.0（adjust_store
      已把缺失如实标注为 adj_missing）；factor=1.0 的日期复用原 Bar（只读，无害）。
    · 只服务**历史因子窗口**，未来收益标签（成交价）不要传进来。
    · 构造新 Bar，**绝不就地改原 lst 里的 Bar**——window 是取数返回的共享切片，
      若就地改会被后续 day 重复乘错。
    """
    if not fac_map:
        return list(window)
    out: List[Bar] = []
    for b in window:
        f = fac_map.get(b.date, 1.0)
        if f == 1.0:
            out.append(b)
        else:
            out.append(Bar(b.date, b.open * f, b.high * f, b.low * f,
                           b.close * f, b.volume, b.amount, b.name))
    return out


def ensure_as_of(bars: Sequence[Bar], as_of_date: str) -> None:
    """硬断言：bars 里绝不允许出现晚于 as_of_date 的 K 线。"""
    as_of = str(as_of_date)
    bad = sorted({b.date for b in bars if b.date > as_of})
    if bad:
        raise FutureDataError(
            "as-of 断言失败：%s 之后的数据被带进了计算（%s）" % (as_of, "、".join(bad[:5]))
        )


def slice_as_of(bars: Sequence[Bar], as_of_date: str) -> List[Bar]:
    """切出「截至 as-of 当天（含）」的 K 线，并先做一次未来数据断言。

    注意：如果该标的当天没有行情（停牌未入表 / 数据缺失），这里返回空列表，
    调用方必须自己判断，不要在这里编一条假 K 线出来。
    """
    ensure_as_of(bars, as_of_date)
    as_of = str(as_of_date)
    return [b for b in bars if b.date <= as_of]


@dataclass(frozen=True)
class FactorSpec:
    """一个因子的完整登记信息。"""

    name: str                         # 机器名，落库用
    label: str                        # 展示名（不含窗口），如「动量」
    weight: float                     # 综合得分里的权重
    higher_is_better: bool            # True = 值越大越好（默认方向）
    min_bars: int                     # 至少需要多少根 K 线才算得出来
    unit: str                         # 'pct' 百分数 / 'ratio' 倍数
    describe: str                     # 一句话解释
    params: Dict[str, float]          # 默认参数
    config_map: Dict[str, str]        # 参数 -> 配置文件里的键
    compute: Callable[[List[Bar], Dict[str, float]], Optional[float]]
    column: Optional[str] = None      # signal_row 里的专用列名，None = 只进 factors_json
    weight_config: Optional[str] = None   # 权重在配置文件里的键；None = 用这里的 weight
    # 市场状态自适应方向（跨行情段体检 2026-10-02 结论）：
    #   动量/均线位置方向随大盘趋势翻转（下跌市反指有效、上涨市正指有效），
    #   量能/波动方向无稳定区分度、固定用 higher_is_better。
    #   dir_bull / dir_bear 任一为 None 时该状态回退 higher_is_better。
    #   ⚠ 2026-10-23 审计降级：dir_bull/dir_bear 仅留作登记（实验口径），
    #   默认不进生产信号——设计段/留出段反号已判过拟合，见 REGIME_FLIP_DEFAULT。
    dir_bull: Optional[bool] = None   # 大盘上行（牛市/反弹段）时用哪个方向
    dir_bear: Optional[bool] = None   # 大盘下行（熊市/调整段）时用哪个方向
    # ── 跨仓因子总表字段（任务卡 101 活1；引擎原生 4 因子留空即可） ─────────
    # source：来源仓（"引擎" / "研究线" / "终端"），用于因子总表分组
    source: str = "引擎"
    # source_path / source_symbol：只读出处（别的仓的文件路径 + 类/函数名），总表要能溯源
    source_path: Optional[str] = None
    source_symbol: Optional[str] = None
    # formula：机器可读的算式摘要，防「定义漂移」——改了公式就必须同步改这行
    formula: Optional[str] = None
    # in_score：是否进引擎综合打分集。外部收编的因子一律 False（不许偷改策略口径）
    in_score: bool = True
    # warmup：研究线口径的「首根有效 bar 数」；None = 与 min_bars 相同
    warmup: Optional[int] = None
    # exit_note：退出打分集的登记（2026-10-23 起支持）。None = 在打分集内；
    #   非 None = 已退出（值照算照落库，仅作影子记录），登记表要原样展示退出原因。
    exit_note: Optional[str] = None

    def key(self) -> str:
        return self.name

    def effective_warmup(self) -> int:
        return int(self.warmup if self.warmup is not None else self.min_bars)


_FACTORS: Dict[str, FactorSpec] = {}


def register(spec: FactorSpec, replace: bool = False) -> FactorSpec:
    """登记一个因子。重复登记同名因子会报错，除非显式 replace=True。"""
    if not spec.name:
        raise ValueError("因子必须有名字")
    if spec.name in _FACTORS and not replace:
        raise ValueError("因子已经登记过：%s（要覆盖请传 replace=True）" % spec.name)
    _FACTORS[spec.name] = spec
    return spec


def all_factors() -> Tuple[FactorSpec, ...]:
    """按登记顺序返回全部因子。"""
    return tuple(_FACTORS.values())


def factor_names() -> Tuple[str, ...]:
    return tuple(_FACTORS.keys())


def get_factor(name: str) -> FactorSpec:
    return _FACTORS[name]


def factor_columns() -> Tuple[str, ...]:
    return tuple(s.column for s in _FACTORS.values() if s.column)


def resolve_params(spec: FactorSpec, cfg: dict, getter) -> Dict[str, float]:
    """把因子参数（含权重）与配置文件对上：配置里没写就用登记时的默认值。

    返回的字典里多带一个 "weight" 键，供主流程算综合得分时取用；
    因子自己的 compute() 只读它需要的键，多一个键不影响。
    """
    out = dict(spec.params)
    for key, config_key in spec.config_map.items():
        out[key] = float(getter(cfg, config_key, out.get(key)))
    if spec.weight_config:
        out["weight"] = float(getter(cfg, spec.weight_config, spec.weight))
    return out


def display_label(spec: FactorSpec, params: Dict[str, float]) -> str:
    """展示名带窗口，例如 动量(20日) / 量能比(5/20日)。"""
    if "short" in params and "long" in params:
        return "%s(%d/%d日)" % (spec.label, int(params["short"]), int(params["long"]))
    if "window" in params:
        return "%s(%d日)" % (spec.label, int(params["window"]))
    return spec.label


def compute_one(spec: FactorSpec, window_bars: List[Bar], params: Dict[str, float]) -> Optional[float]:
    """算一个因子。数据不够、除零、结果不是有限数，一律返回 None（表示「算不出来」）。"""
    try:
        value = spec.compute(window_bars, params)
    except FutureDataError:
        raise
    except Exception:
        return None
    if value is None:
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(v):
        return None
    return round(v, 6)


NORMALIZE_METHOD_DEFAULT = "zscore"   # 2026-10-23 审计：名次→z-score（信息保留更多）
WINSOR_SIGMA = 3.0                    # 去极值：先按 ±3σ 截尾再标准化


def normalize_cross_section(values: Dict[str, Optional[float]],
                            higher_is_better: bool = True,
                            method: str = NORMALIZE_METHOD_DEFAULT) -> Dict[str, Optional[float]]:
    """横截面归一（打分唯一入口，回测层与实盘信号层共用）。

    method="zscore"（默认，2026-10-23 审计整改）：
        先对原始值做 ±3σ winsorize 截尾，再 (v-mean)/std 标准化；
        higher_is_better=False 时取负号。信息保留比名次多、对离群更稳，
        全同值（std=0）时统一给 0.0。
    method="rank"（旧口径，保留可选）：
        第一名 1.0，最后一名 0.0；并列名次**同值同分**——并列者取其名次区间的
        平均归一分（如两人并列第 2/3（共 5 名）都拿 0.625）。

    两种口径都把算不出来的保持 None；只改这一个函数，两侧打分同步生效。
    """
    pairs = [(c, v) for c, v in values.items() if v is not None]
    out: Dict[str, Optional[float]] = {c: None for c in values}
    if not pairs:
        return out

    if method == "zscore":
        if len(pairs) == 1:
            out[pairs[0][0]] = 0.0
            return out
        xs = [float(v) for _, v in pairs]
        mean0 = sum(xs) / len(xs)
        std0 = math.sqrt(sum((x - mean0) ** 2 for x in xs) / len(xs))
        if std0 <= 0:
            for c, _ in pairs:
                out[c] = 0.0
            return out
        lo, hi = mean0 - WINSOR_SIGMA * std0, mean0 + WINSOR_SIGMA * std0
        clipped = [min(max(x, lo), hi) for x in xs]
        mean = sum(clipped) / len(clipped)
        std = math.sqrt(sum((x - mean) ** 2 for x in clipped) / len(clipped))
        sign = 1.0 if higher_is_better else -1.0
        for (c, _), x in zip(pairs, clipped):
            out[c] = 0.0 if std <= 0 else round(sign * (x - mean) / std, 6)
        return out

    pairs.sort(key=lambda kv: kv[1], reverse=bool(higher_is_better))
    n = len(pairs)
    if n == 1:
        out[pairs[0][0]] = 1.0
        return out
    # 先按枚举位置给每个位置的归一分，再把**同值**的分平均回去（同值同分）
    pos_score = [round(1.0 - i / float(n - 1), 6) for i in range(n)]
    i = 0
    while i < n:
        j = i
        while j + 1 < n and pairs[j + 1][1] == pairs[i][1]:
            j += 1
        if j > i:
            avg = round(sum(pos_score[i:j + 1]) / float(j - i + 1), 6)
            for k in range(i, j + 1):
                pos_score[k] = avg
        i = j + 1
    for (code, _), sc in zip(pairs, pos_score):
        out[code] = sc
    return out


REGIME_BULL = "bull"      # 大盘上行
REGIME_BEAR = "bear"      # 大盘下行
REGIME_UNKNOWN = "unknown"   # 指数数据不足，无法判状态

# ── 方向翻转降级（2026-10-23 外部审计，P1-5）────────────────────────────────
# dir_bull/dir_bear（随大盘 20 日动量翻因子方向）当初的依据是「跨行情段体检」
# —— 那是**设计段内**的分段结论；而 data/factor_catalog.json 的留出段验收白纸
# 黑字写着「设计段与留出段反号 → 过拟合，不通过」。同一个证据链不能一边判它
# 过拟合、一边把它当已上线特性跑在每日信号里。
# 因此降级为**待验证假设**：默认**不再进生产信号**（direction_map 回退因子登记
# 默认方向）；做相关研究须显式传 enable_flip=True，并在产物里注明「方向翻转=
# 实验口径」。要恢复上线，先拿留出段（2026 以后）的正向证据过 ICFramework 闸门。
REGIME_FLIP_DEFAULT = False


def regime_flip_enabled(explicit: Optional[bool] = None) -> bool:
    """方向翻转是否生效：显式参数优先，否则取模块默认（False=停用）。"""
    return REGIME_FLIP_DEFAULT if explicit is None else bool(explicit)


def regime_of(index_bars: Optional[Sequence[Bar]], as_of_date: str,
              window: int = 20) -> str:
    """用大盘指数（如 sh000001）截至 as-of 当日的 N 日动量判市场状态。

    指数 20 日动量 > 0 → 上行（bull），<= 0 → 下行（bear），
    数据不足 → unknown（调用方回退因子默认方向）。
    注意：index_bars 允许含未来 K 线（回测场景传的是全区间），内部先切到 as-of。
    """
    if not index_bars:
        return REGIME_UNKNOWN
    as_of = str(as_of_date)
    bars = [b for b in index_bars if b.date <= as_of]
    if len(bars) < window + 1:
        return REGIME_UNKNOWN
    base = bars[-1 - window].close
    last = bars[-1].close
    if not base or not last:
        return REGIME_UNKNOWN
    mom = (last / base - 1.0) * 100.0
    return REGIME_BULL if mom > 0 else REGIME_BEAR


def effective_direction(spec: FactorSpec, regime: str) -> bool:
    """市场状态下的有效方向：bull/bear 有专门登记就用登记值，否则回退默认方向。"""
    if regime == REGIME_BULL and spec.dir_bull is not None:
        return spec.dir_bull
    if regime == REGIME_BEAR and spec.dir_bear is not None:
        return spec.dir_bear
    return spec.higher_is_better


def direction_map(specs: Sequence[FactorSpec],
                  index_bars: Optional[Sequence[Bar]],
                  as_of_date: str, window: int = 20, *,
                  enable_flip: Optional[bool] = None) -> Dict[str, bool]:
    """因子方向表（factor_name -> 该信号日应该用哪个方向）的唯一生成口径。

    ★ 纪律：回测层与实盘信号层都必须调用本函数得到 dir_map，
      禁止两处各写一遍 regime_of + effective_direction（历史事故：实盘漏传
      dir_map，导致实盘永远走因子登记默认方向、回测却走市场状态自适应，
      同一份因子两套口径，回测数字虚高）。

    ★ 方向翻转默认停用（REGIME_FLIP_DEFAULT=False，2026-10-23 审计降级）：
      dir_bull/dir_bear 是设计段内分段体检的产物，留出段验收判「段间反号 →
      过拟合」。要做相关实验须显式传 enable_flip=True。停用时本函数直接返回
      因子登记默认方向（higher_is_better），regime_of 照常可单独调用做观察。

    index_bars 为 None / 数据不足时（或翻转停用时）一律回退因子登记的
    higher_is_better。
    """
    if not regime_flip_enabled(enable_flip):
        return {s.name: s.higher_is_better for s in specs}
    regime = regime_of(index_bars, as_of_date, window)
    return {s.name: effective_direction(s, regime) for s in specs}


# ---------------------------------------------------------------------------
# 四个默认因子。全部都只用「传进来的窗口」里的数据，窗口已经切到 as-of 当天。
# ---------------------------------------------------------------------------
def _f_momentum(window: List[Bar], p: Dict[str, float]) -> Optional[float]:
    n = int(p["window"])
    if len(window) < n + 1:
        return None
    base = window[-1 - n].close
    last = window[-1].close
    if not base:
        return None
    return (last / base - 1.0) * 100.0


def _f_ma_position(window: List[Bar], p: Dict[str, float]) -> Optional[float]:
    m = int(p["window"])
    if len(window) < m:
        return None
    ma = sum(b.close for b in window[-m:]) / float(m)
    if not ma:
        return None
    return (window[-1].close / ma - 1.0) * 100.0


def _f_amount_ratio(window: List[Bar], p: Dict[str, float]) -> Optional[float]:
    short = int(p["short"])
    long_ = int(p["long"])
    if len(window) < long_:
        return None
    a_short = sum(b.amount for b in window[-short:]) / float(short)
    a_long = sum(b.amount for b in window[-long_:]) / float(long_)
    if not a_long:
        return None
    return a_short / a_long


def _f_volatility(window: List[Bar], p: Dict[str, float]) -> Optional[float]:
    n = int(p["window"])
    if len(window) < n + 1:
        return None
    rets = []
    for i in range(len(window) - n, len(window)):
        prev = window[i - 1].close
        cur = window[i].close
        # 脏数据显式退出（2026-10-23 审计）：零/负价不该被静默跳过——那会让
        # 波动率用短了的窗口照样出数。价格为零=数据坏了，宁可不给值。
        if not prev or not cur:
            return None
        rets.append(cur / prev - 1.0)
    if len(rets) < 2:
        return None
    mean = sum(rets) / float(len(rets))
    var = sum((r - mean) ** 2 for r in rets) / float(len(rets) - 1)
    return math.sqrt(var) * math.sqrt(TRADING_DAYS_PER_YEAR) * 100.0


register(FactorSpec(
    name="momentum_20", label="动量", weight=0.40, higher_is_better=False, min_bars=21,
    unit="pct", column="momentum_20", weight_config="信号.因子权重.动量",
    describe="当日收盘价相对 N 个交易日前收盘价的变化率（%）。跨行情段体检（2026-10-02）："
            "2026 下跌段 IC=-0.302 反指（超跌侧命中率更高）→ 默认方向取小；"
            "2025 上涨段 IC=+0.110 正指（强者恒强）→ 上行段取大。"
            "⚠ 方向翻转已停用（2026-10-23 审计降级为待验证假设，留出段反号判过拟合），生产信号恒用默认方向",
    params={"window": 20.0}, config_map={"window": "信号.因子.动量窗口"},
    compute=_f_momentum,
    dir_bull=True, dir_bear=False))

register(FactorSpec(
    name="ma_position_20", label="均线位置", weight=0.30, higher_is_better=False, min_bars=20,
    unit="pct", column="ma_position_20", weight_config="信号.因子权重.均线位置",
    describe="收盘价相对 N 日均线的位置（%）。跨行情段体检：2026 下跌段反指（跌破均线侧更好）→ 默认取小；"
            "2025 上涨段正指（站上均线侧更好）→ 上行段取大。"
            "⚠ 方向翻转已停用（2026-10-23 审计降级为待验证假设），生产信号恒用默认方向",
    params={"window": 20.0}, config_map={"window": "信号.因子.均线窗口"},
    compute=_f_ma_position,
    dir_bull=True, dir_bear=False))

register(FactorSpec(
    name="amount_ratio_5_20", label="量能比", weight=0.0, higher_is_better=True, min_bars=20,
    unit="ratio", column="amount_ratio_5_20", weight_config="信号.因子权重.量能比",
    describe="近短窗平均成交额 ÷ 近长窗平均成交额；体检显示无稳定区分度（IC 符号翻转），保留低权重观察",
    params={"short": 5.0, "long": 20.0},
    config_map={"short": "信号.因子.量能短窗", "long": "信号.因子.量能长窗"},
    compute=_f_amount_ratio,
    exit_note="退出：2026-10-23 甲方拍板。13 因子全量筛选 t=-2.88 显著为负，"
              "注册方向却是「值越大越好」→ 每天往综合分里塞反向噪声。"
              "只退不翻方向（在已消费的数据上反符号 = 方向挖掘）。值照算照落库作影子记录"))

register(FactorSpec(
    name="volatility_20", label="年化波动率", weight=0.15, higher_is_better=False, min_bars=21,
    unit="pct", column="volatility_20", weight_config="信号.因子权重.年化波动率",
    describe="近 N 日收益率的年化标准差（%）；体检显示方向不稳定（首段为正、末段转负），保留低权重观察",
    params={"window": 20.0}, config_map={"window": "信号.因子.波动窗口"},
    compute=_f_volatility))
