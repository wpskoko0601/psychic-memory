# -*- coding: utf-8 -*-
"""信号层 · 标的池（universe）。

口径按「配置里写什么就用什么」，但每条来源都会如实标出来，不假装：

  · hs300    沪深300 成分。先走中证指数公司接口
             akshare index_stock_cons_csindex(symbol='000300')（本机实测可用），
             拿不到再退东方财富接口 index_stock_cons(symbol='000300')（本机实测也能用）。
             两条都拿不到 → 退成内置示例池，并把来源标成 builtin-sample（明确不是真实成分）。
  · custom   用配置「信号.标的池」里手写的代码（离线自检走这条，保证确定性）。

为什么内置池还要留着：自检要能在断网环境跑出确定结果，所以 custom 池不依赖网络。
"""

from __future__ import annotations

import datetime as dt
import json
import os
from typing import Dict, List, Optional, Sequence, Tuple

# 标的池来源标识（会写进输出、日志、数据库备注）
UNIV_CSINDEX = "csindex:index_stock_cons_csindex"
UNIV_EASTMONEY = "eastmoney:index_stock_cons"
UNIV_BUILTIN = "builtin-sample"
UNIV_CUSTOM = "custom-config"
UNIV_PIT = "pit:csindex:asof"            # point-in-time 逐时点成分（防幸存者偏差）
UNIV_REGISTRY = "registry:authority"     # 池注册表权威池（唯一权威，见 data/pool_registry.py）
UNIV_FULL = "full:market-snapshot"       # 全市场快照代码表（scripts/build_full_market_pool.py 生成）

# PIT 时间轴落盘位置（由 scripts/build_pit_universe.py 生成）
PIT_TIMELINE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))), "data", "pit_universe.json")

# ---------------------------------------------------------------------------
# 准入硬过滤（建池前完成；候选 / 回测 / 模拟盘同源）
#
#   ① 高价     最新收盘价 >= 100 元
#   ② ST      名称含 ST（含 *ST）或「退」字（退市整理 / 风险警示）
#   ③ 北交所   代码 8 / 4 / 92 开头（北证 8xx、43x、92x）
#   ④ 科创板   代码 688 开头
#
# 一只票只计一类。判定**分两段、顺序固定**，这样同一只票在任何池里都归同一个桶：
#   第一段（建池即可判，只看代码）：北交所 → 科创板
#   第二段（取到行情才判）：ST → 高价
# 为什么代码类排在前面：custom 池只写代码、没有名称，若先判 ST，同一只
# 「ST+北交所」的票在 hs300 池会进 ST 桶、在 custom 池会进北交所桶 —— 归类不一致。
# 代码类是确定的，先判它；名称与价格要等行情，后判。
# ---------------------------------------------------------------------------
FILTER_HIGH_PRICE = "高价"
FILTER_ST = "ST"
FILTER_BJ = "北交所"
FILTER_STAR = "科创板"
FILTER_KEYS = (FILTER_HIGH_PRICE, FILTER_ST, FILTER_BJ, FILTER_STAR)
PRICE_CAP = 100.0

# 板块类三条的开关（第六批·参数管控）：默认全开 = 现有口径一字未改。
# 之所以做成常量而不是配置项：这三条是「准入硬过滤」的一部分，改口径要走代码变更；
# 参数管控层把它登记进白名单（只读），任何人偷偷把某条改成 False 都会被指纹守卫抓到。
BOARD_FILTERS = {
    FILTER_BJ: True,
    FILTER_STAR: True,
    FILTER_ST: True,
}


def code_exclusion(code: str) -> Optional[str]:
    """第一段：只看代码就能定的两类（北交所 / 科创板）。"""
    c = str(code or "").strip()
    if c.startswith(("8", "4", "92")):
        return FILTER_BJ if BOARD_FILTERS[FILTER_BJ] else None
    if c.startswith("688"):
        return FILTER_STAR if BOARD_FILTERS[FILTER_STAR] else None
    return None


def exclusion_of(code: str, name: str = "", close=None,
                 code_only: bool = False) -> Optional[str]:
    """这只票触发了哪条准入过滤；都没触发返回 None。

    code_only=True：只判代码类（第一段，建池时用）。
    code_only=False：全量四条，顺序 = 北交所 → 科创板 → ST → 高价。
    """
    kind = code_exclusion(code)
    if kind:
        return kind
    if code_only:
        return None
    if "ST" in str(name or "").strip().upper() or "退" in str(name or ""):
        return FILTER_ST if BOARD_FILTERS[FILTER_ST] else None
    if close is not None:
        try:
            if float(close) >= PRICE_CAP:
                return FILTER_HIGH_PRICE
        except (TypeError, ValueError):
            return None
    return None


class UniverseFilter:
    """一次建池的剔除台账：计数 + 明细（可查可审计）。"""

    def __init__(self):
        self.dropped = {k: [] for k in FILTER_KEYS}

    def add(self, code: str, name: str, kind: str, close=None) -> None:
        item = {"code": str(code), "name": str(name or ""), "kind": kind}
        if close is not None:
            try:
                item["close"] = round(float(close), 4)
            except (TypeError, ValueError):
                pass
        self.dropped[kind].append(item)

    def counts(self) -> Dict[str, int]:
        return {k: len(self.dropped[k]) for k in FILTER_KEYS}

    def total(self) -> int:
        return sum(self.counts().values())

    def summary(self) -> str:
        """形如「高价 3 / ST 1 / 北交所 5 / 科创板 2」；一只都没剔就是「无剔除」。"""
        if not self.total():
            return "无剔除"
        return " / ".join("%s %d" % (k, len(self.dropped[k])) for k in FILTER_KEYS)

    def to_json(self) -> str:
        return json.dumps({"counts": self.counts(), "dropped": self.dropped,
                           "price_cap": PRICE_CAP, "order": list(FILTER_KEYS)},
                          ensure_ascii=False, sort_keys=True)

    def note(self) -> str:
        return "准入过滤：" + self.summary()


def filter_universe(u: Universe, price_of=None, name_of=None, code_only: bool = False,
                    out: Optional[UniverseFilter] = None) -> Tuple[Universe, UniverseFilter]:
    """按四条准入规则剔一遍。

    code_only=True：第一段，只剔代码类（北交所 / 科创板）—— 建池时就能判，不白取行情。
    price_of: code -> 最新收盘价；为 None 时不判高价（价格还没取到，不猜）。
    name_of:  code -> 名称；为 None 时用池里自带的名称。行情里的名称更可信
              （custom 池只写代码、没有名称，ST 只能靠行情名判）。
    out: 传入已有的台账则在其上累加（信号层分两段过滤）。
    """
    flt = out if out is not None else UniverseFilter()
    keep: List[str] = []
    names = dict(u.names)
    for code in u.codes:
        close = None
        if price_of is not None and not code_only:
            try:
                close = price_of(code)
            except Exception:                                    # noqa: BLE001
                close = None
        nm = names.get(code, "")
        if name_of is not None and not code_only:
            try:
                nm = name_of(code) or nm
            except Exception:                                    # noqa: BLE001
                pass
        kind = exclusion_of(code, nm, close, code_only=code_only)
        if kind:
            flt.add(code, nm, kind, close)
            names.pop(code, None)
            continue
        keep.append(code)
    return Universe(keep, names, u.source, u.is_real_index, u.note), flt

# 内置示例池：与配置默认值同一批代码，明确标注「不是真实指数成分」
BUILTIN_CODES = ("600519", "000001", "300750", "688981", "002594",
                 "600000", "601318", "000002", "600030")
BUILTIN_NAMES = {
    "600519": "贵州茅台", "000001": "平安银行", "300750": "宁德时代",
    "688981": "中芯国际", "002594": "比亚迪", "600000": "浦发银行",
    "601318": "中国平安", "000002": "万科A", "600030": "中信证券",
}

# ---------------------------------------------------------------------------
# 全市场名称回退表（2026-11-05 新增）
#
# 【为什么需要】**名称不只是显示字段，它参与选股判定**：
#   `tradability.board_of(code, name)` 用 name 判 ST ⇒ ST 票的涨跌停幅度是 5%（不是主板 10%）；
#   而准入硬过滤的「ST 挡门」在**第二段**（要等名称到手才能判）⇒ **name 为空 ⇒ ST 挡门失效**
#   ⇒ ST 票可能进池，且它的「涨停/接近涨停」判定用错幅度。
#   实查 2026-11-05：当天 run 的 278 行里 **54 行 name 为空**（含 300769 / 300919）。
#
# 【为什么原来会空】K 线采集 `quote_source` 本来就接了名称回退
#   （`name = name_of(code) if name_of else ...`），但传进去的 `uni_obj.name_of`
#   只能查到上面那 9 条 `BUILTIN_NAMES` ⇒ **回退源本身几乎是空的**，回退等于没做。
#
# 【这份表是什么】`src/quant/data/stock_names.json`，全市场名称，**入库**，
#   所以「补名称」这件事本身不会像 config.yaml 那样因配置重建而消失。
#   出处与只数一律读文件里的 `_meta`（source / generator / as_of / count），
#   不在这里写死：本段旧文案说的是「4936 只，由前端 stockList.ts（东财 2026-09-11）
#   转换而来，09-11 之后上市的新股没有」——2026-11-13 实测早已不是那样
#   （_meta: sina 三节点、scripts/refresh_stock_names.py 生成、as_of 2026-11-12、
#   count 5579）。名称表是 ST 准入的输入，把它的出处说成一个陈旧快照，
#   会让读的人以为 ST 挡门还停在 09-11，从而去查错的地方。
#   ⚠️ 新股仍可能空：刷新跑没跑、跑成功没有，由 stock_name_table.status() 判，
#   不靠这段注释保证。
# ---------------------------------------------------------------------------
_STOCK_NAMES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                 os.pardir, "data", "stock_names.json")
_STOCK_NAMES: Optional[Dict[str, str]] = None


def stock_names() -> Dict[str, str]:
    """全市场名称表（懒加载一次；读不到就返回空表，不抛异常）。

    解析**委托给 stock_name_table.load_payload**，与新鲜度判据同一份口径。
    此前这里自己写了一遍「names 是 dict 就用、否则当扁平表」，于是新版格式坏掉时
    把 `_meta` 当成一只股票返回（实测：{'_meta': "{'as_of': ...}"}）。
    名称参与 ST 准入，假表比空表更坏。现在坏文件 ⇒ 抛错 ⇒ 这里返回空表，
    同时 stock_name_table.status() 判红，缺口在闸门那边可见，不静默。
    """
    global _STOCK_NAMES
    if _STOCK_NAMES is None:
        try:
            from quant.data import stock_name_table as _snt
            _STOCK_NAMES = _snt.load_payload(_STOCK_NAMES_PATH)[1]
        except Exception:                      # noqa: BLE001 —— 读不到就当没有，不让链路挂
            _STOCK_NAMES = {}
    return _STOCK_NAMES


def name_of(code: str) -> str:
    """按代码取全市场名称；查不到返回空串（**不编名字**）。"""
    if not code:
        return ""
    return stock_names().get(str(code).strip(), "")


class Universe:
    """一次解析出来的标的池。"""

    def __init__(self, codes: Sequence[str], names: Optional[Dict[str, str]] = None,
                 source: str = UNIV_CUSTOM, is_real_index: bool = False, note: str = ""):
        self.codes = [str(c).strip() for c in codes if str(c).strip()]
        self.names = dict(names or {})
        self.source = source
        self.is_real_index = bool(is_real_index)
        self.note = note

    def name_of(self, code: str) -> str:
        return self.names.get(str(code).strip(), "")

    def summary(self) -> str:
        return "%s（%d 只%s）" % (self.source, len(self.codes),
                                  "，真实指数成分" if self.is_real_index else "，非真实指数成分")


def _digits(code) -> str:
    text = str(code).strip()
    if text.endswith(".0"):
        text = text[:-2]
    out = "".join(ch for ch in text if ch.isdigit())
    return out.zfill(6) if out else ""


def _parse_csindex(df) -> Tuple[List[str], Dict[str, str]]:
    """中证指数公司接口：成分券代码 / 成分券名称 / 交易所。"""
    codes: List[str] = []
    names: Dict[str, str] = {}
    cols = {str(c).strip(): c for c in df.columns}
    code_col = cols.get("成分券代码") or cols.get("品种代码")
    name_col = cols.get("成分券名称") or cols.get("品种名称")
    if code_col is None:
        return [], {}
    for record in df.to_dict("records"):
        code = _digits(record.get(code_col))
        if not code or code in names:
            continue
        codes.append(code)
        names[code] = str(record.get(name_col) or "").strip() if name_col is not None else ""
    return codes, names


def _parse_eastmoney(df) -> Tuple[List[str], Dict[str, str]]:
    """东财接口：品种代码 / 品种名称。"""
    codes: List[str] = []
    names: Dict[str, str] = {}
    cols = {str(c).strip(): c for c in df.columns}
    code_col = cols.get("品种代码") or cols.get("成分券代码")
    name_col = cols.get("品种名称") or cols.get("成分券名称")
    if code_col is None:
        return [], {}
    for record in df.to_dict("records"):
        code = _digits(record.get(code_col))
        if not code or code in names:
            continue
        codes.append(code)
        names[code] = str(record.get(name_col) or "").strip() if name_col is not None else ""
    return codes, names


def fetch_index_constituents(symbol: str = "000300") -> Tuple[List[str], Dict[str, str],
                                                              Optional[str], List[str]]:
    """取指数成分。返回 (codes, names, source, notes)。两条在线源都失败时 source=None。"""
    notes: List[str] = []
    try:
        import akshare as ak
        df = ak.index_stock_cons_csindex(symbol=str(symbol))
        codes, names = _parse_csindex(df)
        if codes:
            notes.append("中证指数接口返回 %d 只成分（symbol=%s）" % (len(codes), symbol))
            return codes, names, UNIV_CSINDEX, notes
        notes.append("中证指数接口返回了数据但没解析出成分代码")
    except Exception as exc:                                    # noqa: BLE001
        notes.append("中证指数接口失败：%s: %s" % (type(exc).__name__, exc))

    try:
        import akshare as ak
        df = ak.index_stock_cons(symbol=str(symbol))
        codes, names = _parse_eastmoney(df)
        if codes:
            notes.append("东财成分接口返回 %d 只成分（symbol=%s）" % (len(codes), symbol))
            return codes, names, UNIV_EASTMONEY, notes
        notes.append("东财成分接口返回了数据但没解析出成分代码")
    except Exception as exc:                                    # noqa: BLE001
        notes.append("东财成分接口失败：%s: %s" % (type(exc).__name__, exc))

    return [], {}, None, notes


def builtin_universe(reason: str = "") -> Universe:
    note = "内置示例池：不是真实指数成分，仅供流程演练"
    if reason:
        note += "；" + reason
    return Universe(list(BUILTIN_CODES), dict(BUILTIN_NAMES), UNIV_BUILTIN, False, note)


def pit_universe(day: str, index_symbol: str = "000300",
                 path: Optional[str] = None) -> Optional[Universe]:
    """按 as-of 取**历史时点**成分（防未来信息泄漏 / 幸存者偏差）。

    数据来自 `data/pit_universe.json`（中证调样公告倒推的时间轴，每快照带
    effective_date）。取生效日 ≤ day 的最后一个快照，day 早于最早快照时
    **不外推**返回 None（调用方据此回退当前快照并如实标注偏差）。

    这是把第一步第 1 项「point-in-time 成分」真正用进历史评估的入口：
    回测 / 因子 IC / 筛选在历史上某日跑时，必须用当日实际生效的成员，
    而不是「活到今天的这批票」。
    """
    p = path or PIT_TIMELINE_PATH
    if not os.path.exists(p):
        return None
    try:
        from quant.data.pit_universe import load_pit_timeline, pit_as_of
    except Exception:                                       # noqa: BLE001
        return None
    tl = load_pit_timeline(p)
    if not tl.get("snapshots"):
        return None
    codes = pit_as_of(tl, day)
    if not codes:
        return None
    earliest = (tl.get("dates") or [""])[0]
    note = ("PIT 逐时点成分（中证调样公告倒推，as-of %s），已消除幸存者偏差；"
            "最早快照 %s 之前不外延" % (str(day), earliest))
    return Universe(codes, {}, UNIV_PIT, True, note)


def resolve_universe(mode: Optional[str], custom_codes: Optional[Sequence[str]] = None,
                     custom_names: Optional[Dict[str, str]] = None,
                     index_symbol: str = "000300",
                     as_of: Optional[str] = None,
                     conn=None) -> Universe:
    """按配置把标的池定下来。mode: registry / full / hs300 / custom。

    full（2026-11-17，预注册 pool-switch-feasibility-20261105 §3.1）：
        读每日全市场快照代码表（信号.全市场池文件）。文件缺失/过期直接抛错，
        不静默回退小池。切换日才允许把 信号.标的池来源 改成 full。

    registry（2026-10-26 巡检 C-1 新增）：
        从**池注册表**取权威池成员（`src/quant/data/pool_registry.py`）。
        这是「唯一权威池」原则的落地点 —— 引擎不再自己去抓成分、自己数一遍，
        而是引用注册表里那一份。注册表缺席时**如实降级**：回退 hs300 并在 note 里
        写清楚"注册表是空的，这次用的是成分快照"，不静默换池。

    as_of: 历史时点（YYYY-MM-DD）。传了且 PIT 时间轴覆盖该日 → 用**当时生效**
    的成分（point-in-time，消除幸存者偏差）；PIT 未覆盖（早于最早快照）或
    未就位 → 回退当前快照并如实标注偏差。线上取数（as_of=None）行为不变。
    """
    key = str(mode or "custom").strip().lower()
    if key in ("full", "full_market", "全市场"):
        return _resolve_from_full_file(as_of)
    if key in ("registry", "registry:authority", "authority", "池注册表"):
        return _resolve_from_registry(conn, index_symbol, as_of)
    if key in ("hs300", "hs-300", "csi300", "csi-300", "000300", "沪深300"):
        if as_of:
            # 历史评估优先走 PIT：用当日实际生效成员，不把「活到今天」当答案。
            pit = pit_universe(as_of, index_symbol)
            if pit is not None:
                return pit
            codes, names, source, notes = fetch_index_constituents(index_symbol)
            if codes:
                notes.append(
                    "⚠ PIT 未覆盖 %s（早于最早快照 %s），回退当前快照，"
                    "该日成分含幸存者偏差" % (as_of, _pit_earliest()))
                return Universe(codes, names, source, True, "；".join(notes))
            return builtin_universe("在线成分源都拿不到，已退回内置示例池：" + "；".join(notes))
        codes, names, source, notes = fetch_index_constituents(index_symbol)
        if codes:
            # 幸存者偏差警示（2026-10-23 外部审计，P0-2）：中证/东财接口只给
            # **当前时点**的成分。拿它回测历史区间，期间被剔除/退市/暴跌出局的
            # 票不在池里、后调入的票被倒推成当年成分——回测只赚「活到今天的
            # 那批票」的钱，胜率/收益系统性虚高。在拿到逐时点成分历史
            # （point-in-time membership）之前，这个警示跟着池走、写进 note。
            notes.append(
                "⚠ 幸存者偏差：成分为当前时点快照，无逐时点成分历史；"
                "回测历史区间的收益结论不可直接采信")
            return Universe(codes, names, source, True, "；".join(notes))
        return builtin_universe("在线成分源都拿不到，已退回内置示例池：" + "；".join(notes))
    codes = list(custom_codes or BUILTIN_CODES)
    names = dict(custom_names or BUILTIN_NAMES)
    return Universe(codes, names, UNIV_CUSTOM, False, "来自配置「信号.标的池」")


def _resolve_from_registry(conn, index_symbol: str, as_of: Optional[str]) -> Universe:
    """从池注册表取权威池。注册表空/不可读 → 回退 hs300 并如实标注（不静默换池）。"""
    from quant.data import pool_registry as pr

    own = False
    if conn is None:
        import sqlite3
        conn = sqlite3.connect(pr.default_db_path())
        own = True
    try:
        codes = pr.authority_codes(conn)
        reg = pr.read(conn)
        day = reg.get("signalDay") or ""
    except Exception as exc:                                # noqa: BLE001
        codes, reg, day = [], {}, ""
        note_err = "%s: %s" % (type(exc).__name__, exc)
    else:
        note_err = ""
    finally:
        if own:
            conn.close()

    if codes:
        names = {}
        try:
            import sqlite3 as _s
            c2 = _s.connect(pr.default_db_path())
            try:
                marks = ",".join("?" for _ in codes)
                for r in c2.execute(
                        "SELECT code,name FROM pool_registry_member WHERE pool_id='authority' "
                        "AND code IN (%s)" % marks, codes):
                    names[str(r[0])] = str(r[1] or "")
            finally:
                c2.close()
        except Exception:                                    # noqa: BLE001
            names = {}
        return Universe(codes, names, UNIV_REGISTRY, True,
                        "来自池注册表权威池（信号日 %s）" % (day or "未标注"))

    # 注册表缺席：如实降级，并把"为什么退"写进 note
    why = ("注册表不可读（%s）" % note_err) if note_err else "注册表里权威池为空"
    if as_of:
        pit = pit_universe(as_of, index_symbol)
        if pit is not None:
            pit.note = "%s；已回退 PIT 成分（%s）" % (why, as_of)
            return pit
    got, nm, src, notes = fetch_index_constituents(index_symbol)
    if got:
        notes.append("%s ⇒ 本次回退当前成分快照，口径与注册表不一致，需尽快重建注册表" % why)
        return Universe(got, nm, src, True, "；".join(notes))
    return builtin_universe("%s，且在线成分源都拿不到，已退回内置示例池：%s"
                            % (why, "；".join(notes)))


def _resolve_from_full_file(as_of: Optional[str], path: Optional[str] = None) -> Universe:
    """全市场池（预注册 pool-switch-feasibility-20261105 §3.1 的 mode="full"）。

    读 scripts/build_full_market_pool.py 每日生成的代码表（路径配置键
    信号.全市场池文件，默认 data/full_market_pool.json）。四规则在建池脚本里
    已过完，这里不重复判定、不改口径。

    **fail-closed，不静默回退**：文件缺失/损坏/为空/过期一律抛错停跑。
    registry 分支缺席时可以如实降级到成分快照，full 不行 —— 切到全市场后
    任何「悄悄换回小池」都会让覆盖率/健康闸/因子结论的口径断裂，宁可当天
    没有名单，也不拿 278 只残池冒充 4,344 只全市场。
    """
    import signal_env
    if path is None:
        cfg = signal_env.load_cfg()
        raw = str(signal_env.cget(cfg, "信号.全市场池文件",
                                  os.path.join("data", "full_market_pool.json")))
        path = raw if os.path.isabs(raw) else os.path.join(
            str(signal_env.PROJECT_ROOT), raw)
    try:
        with open(path, encoding="utf-8") as fh:
            payload = json.load(fh)
        codes = [str(c) for c in (payload.get("codes") or [])]
        names = {str(k): str(v or "") for k, v in (payload.get("names") or {}).items()}
        day = str(payload.get("tradeDate") or "")
    except (OSError, ValueError, AttributeError) as exc:
        raise RuntimeError(
            "全市场池文件不可读（%s）：%s —— full 模式不回退小池，"
            "先跑 scripts/build_full_market_pool.py" % (path, exc)) from exc
    if not codes:
        raise RuntimeError("全市场池文件为空（%s）—— 先跑 scripts/build_full_market_pool.py" % path)
    if as_of and day and as_of != day:
        raise RuntimeError(
            "全市场池只有当前快照（%s），无逐时点历史，不能冒充 %s 的 PIT 成分" % (day, as_of))
    today = dt.date.today().isoformat()
    if not as_of and day and day != today:
        raise RuntimeError(
            "全市场池文件过期（tradeDate=%s，今天 %s）—— 先跑 scripts/build_full_market_pool.py，"
            "不拿旧池当今天的意图池" % (day, today))
    return Universe(codes, names, UNIV_FULL, True,
                    "来自全市场快照代码表（%s，%d 只，四规则已剔）" % (day, len(codes)))


def _pit_earliest() -> str:
    """PIT 时间轴最早快照日（用于回退提示）。"""
    try:
        from quant.data.pit_universe import load_pit_timeline
        tl = load_pit_timeline(PIT_TIMELINE_PATH)
        dates = tl.get("dates") or []
        return dates[0] if dates else "未知"
    except Exception:                                       # noqa: BLE001
        return "未知"
