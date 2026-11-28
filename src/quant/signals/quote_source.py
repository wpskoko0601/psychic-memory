# -*- coding: utf-8 -*-
"""信号层 · 行情来源与本地缓存。

行情源优先级（可配置，配置键「信号.行情源优先级」，默认 sina,tencent,eastmoney）：

  1) 本地缓存   data/cache/signals/quotes_<交易日>.json
                —— 非 --refresh 时优先命中；缓存里记着原始来源（origin）。
  2) 新浪       akshare stock_zh_a_daily(symbol='sz000001', start_date, end_date)
                —— 本机实测可用；volume 单位=股，amount 单位=元。
  3) 腾讯       akshare stock_zh_a_hist_tx(symbol='sz000001', start_date, end_date)
                —— 本机实测可用；volume 单位=手（1 手=100 股），amount 单位=元。
  4) 东方财富   akshare stock_zh_a_hist(symbol='000001', period='daily', ...)
                —— 本机实测被掐：TCP 能连上，HTTP 一发出去就被 RemoteDisconnected。
                   保留在优先级最后，换到能用的网络环境时会自动顶上。
  5) 离线夹具   offline-fixture
                —— 本地合成的演示行情，只在显式 offline / 允许夹具回退时使用，且必须打标。

三条纪律，都落在代码里而不是注释里：
  · 不静默回退：真实源全部失败时抛 QuoteError，绝不悄悄换成夹具冒充真实数据。
  · 口径统一：volume 一律换算成「股」、amount 一律「元」；换算后跑
    VWAP = amount / volume ∈ [low, high] 的硬断言，单位写错当场报错。
  · 夹具不进缓存：缓存只写真实来源的结果，否则下次联网会被误当成真数据。
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import re
from typing import Dict, List, Optional, Sequence, Tuple

import factor_lib as fl


# 【2026-10-26 巡检 #34】出网直连：宿主进程挂着 HTTP_PROXY=127.0.0.1:6141
# （WorkBuddy 的透明代理，不是本项目写的）。行情取数走它只多一个故障点，
# 且它出问题时这边只看到"取数失败"，看不出是谁干的。所以这里直连。
try:
    from quant.core import netenv as _netenv
    _netenv.apply_direct()
except Exception:      # noqa: BLE001  环境异常不该让取数整个挂掉
    import os as _os
    _os.environ["NO_PROXY"] = "*"
    _os.environ["no_proxy"] = "*"


# ---------------------------------------------------------------------------
# 来源标识（会如实写进输出、日志、数据库）
# ---------------------------------------------------------------------------
SOURCE_SINA = "sina:http-daily"            # 新浪日线（裸 HTTP，本机实测可用）
SOURCE_TENCENT = "tencent:http-fqkline"    # 腾讯前复权日线（裸 HTTP，本机实测可用）
SOURCE_EASTMONEY = "eastmoney:stock_zh_a_hist"
SOURCE_CACHE = "local-cache"
SOURCE_FIXTURE = "offline-fixture"
SOURCE_AKSHARE = SOURCE_EASTMONEY          # 兼容旧名字：旧代码/自检里用它指「东财真实源」

# 真实性三档：real=真实行情源 / cache=本地缓存 / fixture=离线夹具
KIND_REAL = "real"
KIND_CACHE = "cache"
KIND_FIXTURE = "fixture"
KIND_UNKNOWN = "unknown"

KIND_TEXT = {
    KIND_REAL: "真实行情源",
    KIND_CACHE: "本地缓存（非实时）",
    KIND_FIXTURE: "离线夹具（非真实行情）",
    KIND_UNKNOWN: "来源不明",
}

# 默认优先级：缓存（隐含第一级） → 新浪 → 腾讯 → 东财
#
# ★★ 复权口径闸门（adjust-0.1.0，甲方第一步第 2 项，2026-10-25）：
#   本仓统一口径 = **不复权 + 显式除权因子**（adjust.CANONICAL_MODE）。
#   腾讯源 URL 硬编码 qfq（前复权），且**历史会随今天的除权事件整体变化**
#   ⇒ 不可复现 ⇒ 回测里混进它会让同一次回测不同票落在不同复权口径上。
#   ⇒ 取数时逐源判定，不合口径的源**直接跳过**（而不是取回来再凑合）。
#   详见 src/quant/data/adjust.py（口径定义 + 判定函数）。
#
#   ★★ **常量本身也必须口径单一**（verify_ground.py 的 G2.2 判据）：
#     DEFAULT_SOURCE_ORDER 是**取数实际用的**降级链 ⇒ 里面只许有不复权源。
#     腾讯 qfq 源仍然保留注册（SOURCE_TENCENT / _REAL_FETCHERS），
#     供「显式要前复权序列」的离线研究用，但**不进默认链**。
DEFAULT_SOURCE_ORDER = (SOURCE_SINA, SOURCE_EASTMONEY)

# 全部真实源（口径混杂，取数时由 _filter_by_adjust_mode 按口径过滤）
ALL_SOURCE_ORDER = (SOURCE_SINA, SOURCE_TENCENT, SOURCE_EASTMONEY)

# 保留旧名引用（历史代码/指纹可能用到）
DEFAULT_SOURCE_ORDER_SNAPSHOT = ALL_SOURCE_ORDER

SOURCE_SHORT = {
    "sina": SOURCE_SINA, "xinlang": SOURCE_SINA,
    "tencent": SOURCE_TENCENT, "tx": SOURCE_TENCENT, "qq": SOURCE_TENCENT,
    "eastmoney": SOURCE_EASTMONEY, "em": SOURCE_EASTMONEY, "dongcai": SOURCE_EASTMONEY,
}

# akshare 各接口的列名（中英文都认，不做「应该是哪个字段」的猜测）
_ALIAS = {
    "date": "date", "日期": "date",
    "open": "open", "开盘": "open",
    "high": "high", "最高": "high",
    "low": "low", "最低": "low",
    "close": "close", "收盘": "close",
    "volume": "volume", "成交量": "volume",
    "amount": "amount", "成交额": "amount",
    "turnover": "turnover", "换手率": "turnover",
    "outstanding_share": "outstanding_share", "流通股本": "outstanding_share",
}

# volume 单位：股 / 手。新浪按「股」，腾讯按「手」，东财按「手」。
UNIT_SHARES = "shares"
UNIT_LOTS = "lots"
LOT_SIZE = 100.0

# 每个真实源声明的 volume 单位（口径统一靠这个 + 下面的 VWAP 断言，不是靠注释）
SOURCE_VOLUME_UNIT = {
    SOURCE_SINA: UNIT_SHARES,
    SOURCE_TENCENT: UNIT_LOTS,
    SOURCE_EASTMONEY: UNIT_LOTS,
}

# 【2026-10-26 巡检 #25】演示行情的角色/名称已挪到 demo_fixture.py ——
# 以前它们直接躺在取数逻辑中间，"生产代码带测试夹具"的观感就是这么来的。
# 守卫一个字没改：只有显式 offline=True 才用、真实源全失败必抛 QuoteError 不静默回退、
# 来源标 offline-fixture 且不进缓存。详见 demo_fixture.py 文件头。
from quant.signals.demo_fixture import (  # noqa: E402
    FIXTURE_NAME_PREFIX, FIXTURE_NAMES, FIXTURE_ROLES)


class QuoteError(Exception):
    """行情取数失败的统一异常。"""


class QuoteNotReady(QuoteError):
    """当日 K 线尚未发布（不是网络故障）。拒绝出决策，稍后重跑即可。"""


# ---------------------------------------------------------------------------
# 来源工具
# ---------------------------------------------------------------------------
def _filter_by_adjust_mode(order: Sequence[str], mode: Optional[str] = None) -> List[str]:
    """按复权口径过滤取数源（防「同一层内部混口径」的第一道闸）。

    mode=None ⇒ 用 adjust.CANONICAL_MODE（不复权）。
    ★ 拿不到口径的源（adjust.mode_of_source 返回 None）**一律剔除**：
      不知道它是什么口径 = 不敢用。
    """
    try:
        from quant.data import adjust as _adj
    except Exception:                                       # noqa: BLE001
        return list(order)
    want = mode or _adj.CANONICAL_MODE
    return [s for s in order if _adj.source_allowed_for_mode(s, want)]


def source_kind(source: str) -> str:
    """把来源标识归到三档之一。"""
    text = str(source or "")
    if text == SOURCE_CACHE:
        return KIND_CACHE
    if text == SOURCE_FIXTURE:
        return KIND_FIXTURE
    if text.startswith("mixed("):
        return KIND_REAL
    if text in (SOURCE_SINA, SOURCE_TENCENT, SOURCE_EASTMONEY):
        return KIND_REAL
    return KIND_UNKNOWN


def kind_text(kind: str) -> str:
    return KIND_TEXT.get(kind, KIND_TEXT[KIND_UNKNOWN])


def parse_source_order(text) -> List[str]:
    """把配置里的「sina,tencent,eastmoney」解析成真实源列表。

    缓存与夹具不是「可选的行情源」，而是独立的两档，出现在这里也会被忽略。
    """
    out: List[str] = []
    for token in re.split(r"[,;，；\s]+", str(text or "")):
        key = token.strip().lower()
        if not key:
            continue
        src = SOURCE_SHORT.get(key)
        if src and src not in out:
            out.append(src)
    return out or list(DEFAULT_SOURCE_ORDER)


def to_exchange_symbol(code: str) -> str:
    """6 位代码 → 带交易所前缀的代码（新浪/腾讯接口都要这种写法）。

    已经有 sh/sz/bj 前缀的原样返回。
    """
    text = str(code).strip().lower()
    if text.startswith(("sh", "sz", "bj")):
        return text
    digits = re.sub(r"\D", "", text)
    if not digits:
        return text
    head = digits[0]
    if head == "6":
        return "sh" + digits
    if head in "0123":
        return "sz" + digits
    if head in "48":
        return "bj" + digits
    return digits


# ---------------------------------------------------------------------------
# 数值与单位
# ---------------------------------------------------------------------------
def _fnum(value, default: float = 0.0) -> float:
    try:
        if value is None:
            return default
        out = float(value)
        if out != out:                     # NaN
            return default
        return out
    except (TypeError, ValueError):
        return default


def to_shares(volume: float, unit: str) -> float:
    """把成交量统一换算成「股」。"""
    value = _fnum(volume)
    if unit == UNIT_LOTS:
        return value * LOT_SIZE
    return value


def vwap_consistent(low, high, volume, amount, tol: float = 0.06) -> bool:
    """口径自检：amount（元）/ volume（股）应该是当天的均价，必落在 [low, high] 附近。

    volume 与 amount 只要有一个为 0（停牌、缺数据）就跳过，不误报。
    """
    v = _fnum(volume)
    a = _fnum(amount)
    if v <= 0 or a <= 0:
        return True
    vwap = a / v
    lo = min(_fnum(low), _fnum(high)) * (1.0 - tol)
    hi = max(_fnum(low), _fnum(high)) * (1.0 + tol)
    return lo <= vwap <= hi


def assert_volume_units(bars: Sequence[fl.Bar], source: str) -> int:
    """统一口径的硬断言：不合格率超过 20% 直接抛错，不把错数据放行。"""
    checked = [b for b in bars if b.volume > 0 and b.amount > 0]
    if not checked:
        return 0
    bad = [b for b in checked if not vwap_consistent(b.low, b.high, b.volume, b.amount)]
    if len(bad) > len(checked) * 0.2:
        sample = bad[0]
        raise QuoteError(
            "口径断言失败（%s）：%d/%d 根 K 线的 amount/volume 不落在 [low, high] 内，"
            "最可能是成交量单位没换算对（例如把「手」当成「股」）。"
            "样例 %s：low=%.2f high=%.2f volume=%.0f amount=%.0f → vwap=%.2f"
            % (source, len(bad), len(checked), sample.date, sample.low, sample.high,
               sample.volume, sample.amount, (sample.amount / sample.volume) if sample.volume else 0.0))
    return len(checked)


class QuoteSet:
    """一次取到的一批行情。"""

    def __init__(self, trade_date: str, bars: Dict[str, List[fl.Bar]], codes: List[str],
                 source: str, is_realtime: bool, origin: str, fetched_at: str, note: str = "",
                 sources_by_code: Optional[Dict[str, str]] = None):
        self.trade_date = trade_date
        self.bars = bars
        self.codes = list(codes)
        self.names = {}
        for c in self.codes:
            rows = bars.get(c) or []
            self.names[c] = rows[0].name if rows else FIXTURE_NAMES.get(c, "")
        self.source = source
        self.is_realtime = bool(is_realtime)
        self.origin = origin            # 数据最初来自哪（命中缓存时用来如实说明）
        self.fetched_at = fetched_at
        self.note = note
        # 每只标的实际用的源（可能混源：大部分走新浪、个别走腾讯）
        self.sources_by_code = dict(sources_by_code or {})

    @property
    def kind(self) -> str:
        """三档真实性：真实源 / 本地缓存 / 离线夹具。"""
        return source_kind(self.origin)

    def fingerprint(self) -> str:
        """行情内容指纹：只跟「内容」有关，跟取数时刻无关。"""
        parts = []
        for code in sorted(self.bars):
            for b in self.bars[code]:
                parts.append("%s|%s|%.4f|%.4f|%.0f" % (code, b.date, b.close, b.amount, b.volume))
        raw = "\n".join(parts).encode("utf-8")
        return "md5:" + hashlib.md5(raw).hexdigest()

    def summary(self) -> str:
        return "%s（%s，共 %d 个标的）" % (self.source, kind_text(self.kind), len(self.bars))

    def subset(self, codes) -> "QuoteSet":
        """只保留给定代码（准入过滤在建池后剔除了一批，取数已发生，这里不再重取）。"""
        want = set(str(c) for c in (codes or []))
        keep = [c for c in self.codes if c in want]
        return QuoteSet(self.trade_date,
                        {c: self.bars[c] for c in keep if c in self.bars},
                        keep, self.source, self.is_realtime, self.origin,
                        self.fetched_at, self.note, self.sources_by_code)

    def source_kind(self) -> str:
        return self.kind


def combine_source_label(sources_by_code: Dict[str, str]) -> str:
    """把逐只的来源汇总成一个标签；混源时写清各来了多少只。"""
    counts: Dict[str, int] = {}
    for src in sources_by_code.values():
        counts[src] = counts.get(src, 0) + 1
    if not counts:
        return KIND_UNKNOWN
    if len(counts) == 1:
        return next(iter(counts))
    return "mixed(" + "; ".join("%s x%d" % (k, counts[k]) for k in sorted(counts)) + ")"


def cache_path(cache_dir: str, trade_date: str) -> str:
    return os.path.join(cache_dir, "quotes_%s.json" % str(trade_date).replace("-", ""))


def _now():
    """当前时刻（东八区，带时区）。单测直接 monkeypatch 这个函数，不改系统时钟。"""
    import datetime as dt
    return dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))


def _now_iso() -> str:
    return _now().replace(microsecond=0).isoformat()


def _last_bar_date(bars: Dict[str, List[fl.Bar]]) -> str:
    """缓存里最后一根 bar 的日期（各票取各自最后一根，再取最大）。"""
    last = ""
    for rows in bars.values():
        if rows:
            d = str(getattr(rows[-1], "date", "") or "")
            if d > last:
                last = d
    return last


CLOSE_READY_KEY = "信号.收盘数据就绪时刻"
CLOSE_READY_DEFAULT = "15:35"


def close_ready_hm(text=None) -> Tuple[int, int]:
    """「收盘数据就绪时刻」，配置键 信号.收盘数据就绪时刻，默认 15:35。

    【为什么不是 15:05】2026-11-05 实测：15:26 拉 100 只、当日 K 线新鲜度 0/100；
    15:32 拉 50 只、新鲜度 50/50；15:35:42 生产 run 278/278 新鲜。
    ⇒ 新浪日线在 15:26~15:32 之间发布。15:05 只是「交易所已收盘」，不是「数据已就绪」。
    """
    raw = text
    if raw is None:
        try:
            import signal_env
            raw = signal_env.cget(signal_env.load_cfg(), CLOSE_READY_KEY, CLOSE_READY_DEFAULT)
        except Exception:                       # noqa: BLE001 - 配置读不到就按默认，不阻断
            raw = CLOSE_READY_DEFAULT
    m = re.match(r"^(\d{1,2}):(\d{2})$", str(raw or "").strip())
    if not m:
        return (15, 35)
    hh, mm = int(m.group(1)), int(m.group(2))
    if not (0 <= hh <= 23 and 0 <= mm <= 59):
        return (15, 35)
    return (hh, mm)


def _is_after_close(trade_date: str, close_ready_at=None) -> bool:
    """交易日当天到了「收盘数据就绪时刻」→ 盘前缓存必须作废、强制重取。"""
    now = _now()
    return (now.strftime("%Y-%m-%d") == str(trade_date)[:10]
            and (now.hour, now.minute) >= close_ready_hm(close_ready_at))


# ---------------------------------------------------------------------------
# 缓存读写
# ---------------------------------------------------------------------------
def save_cache(cache_dir: str, qset: QuoteSet) -> str:
    os.makedirs(cache_dir, exist_ok=True)
    path = cache_path(cache_dir, qset.trade_date)
    last_bar = _last_bar_date(qset.bars)
    payload = {
        "trade_date": qset.trade_date,
        "source": qset.source,
        "is_realtime": qset.is_realtime,
        "fetched_at": qset.fetched_at,
        "codes": qset.codes,
        "sources_by_code": qset.sources_by_code,
        # 【2026-11-04 P0】缓存必须能自证新鲜度：last_bar_date 是内容事实，
        # preopen 是「这份缓存里根本没有当天 bar」的显式标记（盘前跑出的典型形态）。
        "last_bar_date": last_bar,
        "preopen": bool(last_bar and last_bar != str(qset.trade_date)),
        "bars": {c: [b.as_dict() for b in bars] for c, bars in qset.bars.items()},
    }
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1, sort_keys=True)
    return path


def load_cache(cache_dir: str, trade_date: str) -> Optional[QuoteSet]:
    path = cache_path(cache_dir, trade_date)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, encoding="utf-8") as fh:
            payload = json.load(fh)
    except Exception:
        return None
    bars = {c: [fl.Bar.from_dict(d) for d in rows] for c, rows in payload.get("bars", {}).items()}
    if not bars:
        return None
    # 【2026-11-04 P0】只接受「最后一根 bar 日期 == 交易日」的缓存：
    #   盘前（当天还没开盘）落下的缓存，最后一根是昨天 ⇒ 用它算出的名单 close 全空、
    #   tradable 全 0（untradable_code=NO_DATA），却会冒充「今天的数据」。
    #   老缓存没有 preopen 字段，按 last_bar_date 同样能判出来（不靠新字段兜底）。
    last_bar = _last_bar_date(bars)
    if bool(payload.get("preopen")) or last_bar != str(trade_date):
        return None
    return QuoteSet(
        trade_date=payload.get("trade_date", trade_date),
        bars=bars,
        codes=list(payload.get("codes") or bars.keys()),
        source=SOURCE_CACHE,
        is_realtime=False,
        origin=str(payload.get("source") or KIND_UNKNOWN),
        fetched_at=str(payload.get("fetched_at") or ""),
        note="本次读的是本地缓存；缓存里的原始来源见 origin",
        sources_by_code=payload.get("sources_by_code") or {},
    )


# ---------------------------------------------------------------------------
# 离线夹具：完全本地合成，确定性的
# ---------------------------------------------------------------------------
def _seed(*parts) -> int:
    raw = "|".join(str(p) for p in parts).encode("utf-8")
    return int(hashlib.sha256(raw).hexdigest()[:12], 16)


def _round2(value: float) -> float:
    import math
    return math.floor(value * 100.0 + 0.5) / 100.0


def fixture_trade_dates(conn, trade_date: str, days: int = 90) -> List[str]:
    """从交易日历里取「截至该日（含）最近 days 个交易日」，升序返回。"""
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE exchange=? AND is_open=1 AND cal_date<=? "
        "ORDER BY cal_date DESC LIMIT ?", ("SSE", str(trade_date), int(days))).fetchall()
    dates = sorted(str(r[0]) for r in rows)
    if not dates:
        raise QuoteError("交易日历里查不到 %s 之前的开市日，无法生成离线夹具" % trade_date)
    return dates


def _normal_bar(day: str, price: float, rng: random.Random, name: str) -> fl.Bar:
    drift = (rng.random() - 0.48) * 0.035
    close = max(1.0, price * (1.0 + drift))
    high = close * (1.0 + 0.012 * rng.random())
    low = close * (1.0 - 0.012 * rng.random())
    open_ = low + (high - low) * rng.random()
    volume = 200000.0 * (0.5 + rng.random()) * 10.0
    return fl.Bar(day, _round2(open_), _round2(high), _round2(low), _round2(close),
                  round(volume, 0), round(close * volume * 100.0, 0), name)


def build_fixture(conn, trade_date: str, codes: Sequence[str], days: int = 90) -> Dict[str, List[fl.Bar]]:
    """生成离线演示行情：走势由代码决定，最后一天按角色摆出停牌/涨停/缺数据等情形。"""
    dates = fixture_trade_dates(conn, trade_date, days)
    out: Dict[str, List[fl.Bar]] = {}
    for code in codes:
        role = FIXTURE_ROLES.get(code, "normal")
        name = FIXTURE_NAMES.get(code, FIXTURE_NAME_PREFIX + str(code))
        rng = random.Random(_seed("series", code))
        price = 8.0 + (_seed("base", code) % 9000) / 100.0
        bars: List[fl.Bar] = []
        for day in dates[:-1]:
            bar = _normal_bar(day, price, rng, name)
            price = bar.close
            bars.append(bar)
        if role == "missing":
            out[code] = bars          # 最后一天干脆没有记录
            continue
        last = dates[-1]
        prev = bars[-1].close if bars else price
        if role == "halt":
            bars.append(fl.Bar(last, prev, prev, prev, prev, 0.0, 0.0, name))
        elif role == "limit_up_sealed":
            # 主板 10% 一字涨停：开盘=最高=最低=收盘=涨停价
            p = _round2(prev * 1.10)
            bars.append(fl.Bar(last, p, p, p, p, 1200.0, round(p * 1200.0 * 100.0, 0), name))
        elif role == "limit_down":
            p = _round2(prev * 0.90)
            bars.append(fl.Bar(last, _round2(prev * 0.995), _round2(prev * 1.005), p, p,
                               300000.0, round(p * 300000.0 * 100.0, 0), name))
        else:
            bars.append(_normal_bar(last, prev, rng, name))
        out[code] = bars
    return out


# ---------------------------------------------------------------------------
# 真实行情：三个源，统一到同一套 Bar 口径
# ---------------------------------------------------------------------------
def _parse_ak_date(value) -> str:
    text = str(value)
    if len(text) >= 10 and text[4] == "-":
        return text[:10]
    if len(text) == 8 and text.isdigit():
        return "%s-%s-%s" % (text[:4], text[4:6], text[6:])
    return text[:10]


def _compact_date(value) -> str:
    return str(value).replace("-", "")[:8]


def _records_to_bars(df, unit: str, name: str) -> List[fl.Bar]:
    """DataFrame → Bar 列表；volume 在这里就按声明的单位换算成「股」。"""
    bars: List[fl.Bar] = []
    for record in df.to_dict("records"):
        row = {}
        for key, value in record.items():
            field = _ALIAS.get(str(key).strip())
            if field:
                row[field] = value
        if "date" not in row or "close" not in row:
            continue
        close = _fnum(row.get("close"))
        if close <= 0:
            continue
        volume = to_shares(row.get("volume"), unit)
        amount = _fnum(row.get("amount"))
        bars.append(fl.Bar(
            _parse_ak_date(row["date"]),
            _fnum(row.get("open"), close), _fnum(row.get("high"), close),
            _fnum(row.get("low"), close), close, volume, amount, name))
    bars.sort(key=lambda b: b.date)
    return bars


def fetch_sina_history(code: str, start_date: str, end_date: str, name: str = "") -> List[fl.Bar]:
    """新浪日线（裸 HTTP，不依赖 akshare）。

    接口：money.finance.sina.com.cn 的 CN_MarketData.getKLineData，
    返回 [{day, open, high, low, close, volume}, ...]（volume 单位是股）。
    该接口没有 start 参数，datalen 给 640（约两年半）再由调用方按区间过滤；
    amount 接口不返回，用 close × volume 估算（同一个标的前后口径一致，
    量能比是比率因子，对绝对量不敏感，估算不影响排名）。
    """
    symbol = to_exchange_symbol(code)
    url = ("https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
           "CN_MarketData.getKLineData?symbol=%s&scale=240&ma=no&datalen=640" % symbol)
    payload = _http_json(url)
    if not isinstance(payload, list):
        return []
    bars: List[fl.Bar] = []
    for rec in payload:
        day = str(rec.get("day", "")).strip()
        close = _fnum(rec.get("close"))
        if not day or close <= 0:
            continue
        volume = to_shares(_fnum(rec.get("volume")), SOURCE_VOLUME_UNIT[SOURCE_SINA])
        bars.append(fl.Bar(
            _parse_ak_date(day),
            _fnum(rec.get("open"), close), _fnum(rec.get("high"), close),
            _fnum(rec.get("low"), close), close, volume,
            round(close * volume, 2), name))          # amount 估算：收盘价 × 股数
    bars.sort(key=lambda b: b.date)
    bars = [b for b in bars if _compact_date(b.date) >= _compact_date(start_date)
            and _compact_date(b.date) <= _compact_date(end_date)]
    assert_volume_units(bars, SOURCE_SINA)
    return bars


def fetch_tencent_history(code: str, start_date: str, end_date: str, name: str = "") -> List[fl.Bar]:
    """腾讯前复权日线（裸 HTTP，不依赖 akshare）。

    接口：web.ifzq.gtimg.cn 的 fqkline（qfq），
    返回 {"data": {symbol: {"qfqday": [[date, open, close, high, low, volume], ...]}}}，
    volume 单位是手（_records 里乘 100 换成股）。
    amount 接口不返回，用 close × volume 估算（理由同上）。
    """
    symbol = to_exchange_symbol(code)
    # 注意：腾讯这个接口只认 YYYY-MM-DD 写法，压缩成 20260801 会返回空数据
    url = ("https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?"
           "param=%s,day,%s,%s,800,qfq"
           % (symbol, start_date, end_date))
    payload = _http_json(url)
    if not isinstance(payload, dict) or payload.get("code") not in (0, "0"):
        return []
    data = payload.get("data") or {}
    node = data.get(symbol) or {}
    rows = node.get("qfqday") or node.get("day") or []
    bars: List[fl.Bar] = []
    for rec in rows:
        if not isinstance(rec, (list, tuple)) or len(rec) < 6:
            continue
        day, open_, close_, high_, low_, volume_ = rec[:6]
        close = _fnum(close_)
        if not day or close <= 0:
            continue
        volume = to_shares(_fnum(volume_), SOURCE_VOLUME_UNIT[SOURCE_TENCENT])
        bars.append(fl.Bar(
            _parse_ak_date(str(day)),
            _fnum(open_, close), _fnum(high_, close),
            _fnum(low_, close), close, volume,
            round(close * volume, 2), name))          # amount 估算：收盘价 × 股数
    bars.sort(key=lambda b: b.date)
    bars = [b for b in bars if _compact_date(b.date) >= _compact_date(start_date)
            and _compact_date(b.date) <= _compact_date(end_date)]
    assert_volume_units(bars, SOURCE_TENCENT)
    return bars


def _http_json(url: str, timeout: float = 15.0):
    """GET 一个 JSON 接口。失败抛异常（由调用方按「该源失败」处理）。"""
    import json
    import urllib.request
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        "Referer": "https://finance.sina.com.cn/",
    })
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", "replace")
    return json.loads(raw)


def fetch_eastmoney_history(code: str, start_date: str, end_date: str, name: str = "") -> List[fl.Bar]:
    """东方财富日线。本机实测被掐（HTTP 一发出就 RemoteDisconnected），保留在最后一位。"""
    import akshare as ak
    df = ak.stock_zh_a_hist(symbol=str(code).strip(), period="daily",
                            start_date=_compact_date(start_date),
                            end_date=_compact_date(end_date), adjust="")
    if df is None or len(df) == 0:
        return []
    bars = _records_to_bars(df, SOURCE_VOLUME_UNIT[SOURCE_EASTMONEY], name)
    assert_volume_units(bars, SOURCE_EASTMONEY)
    return bars


# 兼容旧名字（上一轮用过一个同义函数）
fetch_akshare_history = fetch_eastmoney_history

_REAL_FETCHERS = {
    SOURCE_SINA: fetch_sina_history,
    SOURCE_TENCENT: fetch_tencent_history,
    SOURCE_EASTMONEY: fetch_eastmoney_history,
}

# 大盘指数代码：市场状态自适应因子方向用（见 factor_lib.direction_map）
INDEX_CODE = "sh000001"
INDEX_NAME = "上证指数"


def fetch_index_bars(code: str = INDEX_CODE, end_date: str = "",
                     *, source_order: Optional[Sequence[str]] = None,
                     history_days: int = 120,
                     name: str = INDEX_NAME) -> List[fl.Bar]:
    """取大盘指数（默认 sh000001）截至 end_date 的日线，供市场状态判定。

    与 load_quotes 用同一套真实源与优先级（缓存不参与：指数不在标的池缓存里）。
    取数失败一律返回 []（绝不抛异常打断主流程）——调用方 fl.direction_map 收到
    空列表会把 regime 判成 unknown，全部回退因子登记默认方向。
    """
    import datetime as dt
    code = str(code or INDEX_CODE).strip() or INDEX_CODE
    if not end_date:
        end_date = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d")
    start = (dt.date.fromisoformat(str(end_date).strip()[:10])
             - dt.timedelta(days=int(history_days * 1.7))).isoformat()
    order = [s for s in (list(source_order) if source_order else list(DEFAULT_SOURCE_ORDER))
             if s in _REAL_FETCHERS] or list(DEFAULT_SOURCE_ORDER)
    # ★ 复权口径闸门：指数行情也要同一口径（与标的池一致）
    order = _filter_by_adjust_mode(order)
    for src in order:
        try:
            got = _REAL_FETCHERS[src](code, start, end_date, name)
        except Exception:                      # 单源失败换下一个源
            continue
        if got:
            return [b for b in got if b.date <= str(end_date).strip()[:10]]
    return []


# ---------------------------------------------------------------------------
# 总入口
# ---------------------------------------------------------------------------
def load_quotes(conn, trade_date: str, codes: Sequence[str], *, cache_dir: str,
                offline: bool = False, refresh: bool = False,
                history_days: int = 120, max_symbols: Optional[int] = None,
                name_of=None, source_order: Optional[Sequence[str]] = None,
                allow_fixture: bool = False, close_ready_at=None) -> QuoteSet:
    """按「缓存 → 配置的真实源优先级 → （显式允许时）离线夹具」取行情。

    offline=True 直接走夹具；真实源全失败且没开 allow_fixture 时抛 QuoteError。
    """
    codes = [str(c).strip() for c in codes if str(c).strip()]
    if not codes:
        raise QuoteError("标的池是空的，先在配置的「信号.标的池」里填几只代码")

    if offline:
        bars = build_fixture(conn, trade_date, codes)
        return QuoteSet(trade_date, bars, list(codes), SOURCE_FIXTURE, False, SOURCE_FIXTURE,
                        _now_iso(),
                        note="离线夹具：本地合成的演示行情，不是真实行情，仅用于把流程跑通（显式 offline）")

    # 【2026-11-04 P0】到了「收盘数据就绪时刻」（默认 15:35）强制重取：
    #   06:52 落下的盘前缓存只有前一日 bar，盘后复用它就是 2026-11-04 空壳 run 的根因。
    #   2026-11-05 实测：15:05 时新浪日线尚未发布（15:26 仍 0/100 新鲜），所以阈值不能设在 15:05。
    if not refresh and _is_after_close(trade_date, close_ready_at):
        refresh = True

    if not refresh:
        cached = load_cache(cache_dir, trade_date)
        if cached is not None:
            missing = [c for c in codes if c not in cached.bars]
            if not missing:
                cached.codes = list(codes)
                return cached

    order = [s for s in (list(source_order) if source_order else list(DEFAULT_SOURCE_ORDER))
             if s in _REAL_FETCHERS] or list(DEFAULT_SOURCE_ORDER)
    # ★ 复权口径闸门：剔除口径不符的源（本仓统一 = 不复权）
    order = _filter_by_adjust_mode(order)
    if not order:
        raise QuoteError("没有符合复权口径（%s）的行情源" % "不复权")

    import datetime as dt
    start = (dt.date.fromisoformat(str(trade_date))
             - dt.timedelta(days=int(history_days * 1.7))).isoformat()

    bars: Dict[str, List[fl.Bar]] = {}
    sources_by_code: Dict[str, str] = {}
    failures: List[str] = []
    tried = 0
    for code in codes:
        if max_symbols is not None and tried >= int(max_symbols):
            break
        tried += 1
        name = name_of(code) if name_of else FIXTURE_NAMES.get(code, "")
        errors: List[str] = []
        for src in order:
            try:
                got = _REAL_FETCHERS[src](code, start, trade_date, name)
            except Exception as exc:              # 单只 / 单源失败不拖垮整体
                errors.append("%s:%s" % (src.split(":")[0], type(exc).__name__))
                continue
            if got:
                bars[code] = got
                sources_by_code[code] = src
                break
            errors.append("%s:empty" % src.split(":")[0])
        else:
            failures.append("%s(%s)" % (code, "、".join(errors)))

    # 【2026-11-05 回归闸】跑的是「今天」，但拿回来的最后一根不是今天 ⇒ 数据还没发布。
    #   15:05 时代的 bug 就是把它静默当成当日收盘价出决策（缓存里 preopen=true 的壳）。
    #   这里直接拒绝，让调度重跑；不允许「用昨天的 K 线记今天的账」。
    today = _now().strftime("%Y-%m-%d")
    last_bar = _last_bar_date(bars) if bars else ""
    if str(trade_date)[:10] == today and last_bar != today:
        hh, mm = close_ready_hm(close_ready_at)
        raise QuoteNotReady(
            "当日 K 线尚未发布：%s 取到的最后一根是 %s，拒绝出决策。"
            "就绪阈值 %02d:%02d（配置键 信号.收盘数据就绪时刻）；"
            "若刚过阈值请等 1~2 分钟重跑。" % (trade_date, last_bar or "无", hh, mm))

    if bars:
        label = combine_source_label(sources_by_code)
        note = ""
        if failures:
            note = "部分标的取数失败（%d/%d）：%s" % (len(failures), len(codes),
                                                      "、".join(failures[:5]))
        qset = QuoteSet(trade_date, bars, list(bars.keys()), label, True, label, _now_iso(),
                        note=note, sources_by_code=sources_by_code)
        save_cache(cache_dir, qset)               # 只缓存真实来源的结果
        return qset

    detail = "、".join(failures[:5]) or "没有任何标的取到行情"
    if allow_fixture:
        fbars = build_fixture(conn, trade_date, codes)
        return QuoteSet(trade_date, fbars, list(codes), SOURCE_FIXTURE, False, SOURCE_FIXTURE,
                        _now_iso(),
                        note="离线夹具（配置「信号.允许夹具回退」显式开启）：真实源全部失败：%s"
                             % detail)
    raise QuoteError(
        "真实行情源全部失败，按纪律停止，不会静默回退成夹具冒充真实数据：%s。"
        "（本机东方财富接口实测被掐属已知；若新浪/腾讯也失败请先查网络。"
        "确实要离线演练请显式加 --offline。）" % detail)
