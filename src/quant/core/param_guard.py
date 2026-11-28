# -*- coding: utf-8 -*-
"""参数管控三件套（param-guard-0.1.0）· 白名单 + 唯一入口 + 运行时指纹守卫

为什么要有这一层
----------------
系统进入「频繁改参数」阶段（滑点建模、网格标定都要动参数）。参数裸奔的三个后果：
改了没留痕（过两天没人记得为什么是 0.08）、改了没校验（把 0.5 写成 5 也照跑）、
改了没闸门（回测用的参数和真跑用的参数不是同一套，账永远对不上）。

三件套
------
① 白名单 `_LOCKED`：12 个受管控参数，逐项登记「中文名 / 取值来源 / 能不能改」。
   白名单之外的一律不管（例如因子权重、模拟资金），改它们不会触发守卫。
② 唯一合法入口 `apply_upgrade(param, old, new, reason, by)`：
   校验旧值 → 写配置 → 刷新基线 → 审计留痕（audit_event，event_type=PARAM_CHANGE）
   一步完成。除它之外没有任何代码路径能改这些参数的基线。
③ 运行时守卫 `guard_params(layer)`：
   信号 / 回测 / 模拟每次运行前，现算一遍当前值指纹，与基线指纹比。
   · 一致 → 放行（并把指纹写进日志，这就是「跑过且没被改」的证据）；
   · 不一致且账本里没有对应的 PARAM_CHANGE 事件（= 没走合法入口）→ 留痕 + 抛错拒绝运行。
   ⚠️ 基线不是「批过一次就终身免检」：每次运行都重算、都比，没有 skip 开关。

谁说了算
--------
**audit_event 账本是唯一真相，param_baseline 只是缓存。**
每次守卫都会用「账本里最后一条 PARAM_CHANGE 事件的 fingerprint_after」去核对基线表
重算出来的指纹——两者不一致就说明基线表被人直接改过（P3 就是打这个）。

12 个参数的两种来源
-------------------
· 配置型（8 个）：值存在 config.yaml（没有就按模板默认）。apply_upgrade 能改。
· 契约型（3 个）：值由代码常量 / 契约原文决定（价签上限、T+1 成交、板块剔除清单）。
  登记进白名单是为了「一改就被抓」：apply_upgrade 拒改，要改必须走代码变更，
  改完指纹自然变，守卫会要求重新登记基线。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import os
import re
import shutil
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

HERE = Path(__file__).resolve().parent            # .../src/quant/core
SRC_DIR = HERE.parents[1]                          # .../src
PROJECT_ROOT = HERE.parents[2]                     # 项目根
SIGNALS_DIR = SRC_DIR / "quant" / "signals"
AUDIT_DIR = SRC_DIR / "quant" / "audit"             # 审计层是平铺模块名（audit_env / audit_store）

PARAM_VERSION = "param-guard-0.1.0"

DEFAULT_DB_REL = "data/quant_data.db"
USER_CONFIG_NAME = "config.yaml"
TEMPLATE_NAME = "config.example.yaml"

# 守卫事件统一挂在这个 run_id 下（它不是某一次回测/模拟，而是「参数这件事」）
GUARD_RUN_ID = "param-guard"

log = logging.getLogger("quant.param_guard")

# 哨兵值：字面值有特殊语义，展示时必须翻译，不能裸给数字。
# 9.99 = 999% 回撤，实盘不可能触发 → 等价于「不设机械止损」。
SENTINEL_NO_STOP = 9.99

_WRITABLE_KINDS = ("float", "int")


class ParamError(Exception):
    """参数管控自己抛的错（入口用错、白名单外、值不合法）。"""


class ParamDrift(ParamError):
    """当前参数值与基线不一致，且没有走合法入口 → 拒绝运行。"""


class BaselineTampered(ParamError):
    """基线表与审计账本对不上 → 基线被人直接改过。"""


# ---------------------------------------------------------------------------
# 白名单：11 个，顺序按拍板时的列法
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class ParamSpec:
    """一个受管控参数的登记信息。"""

    name: str                                  # 英文键（apply_upgrade 的 param 参数）
    zh: str                                    # 中文名（给人看）
    kind: str                                  # float / int / bool / board
    writable: bool                             # 能不能通过 apply_upgrade 改
    default: Any = None                        # 配置缺失时的默认值
    config_path: Optional[Tuple[str, str]] = None   # (段, 键)，None = 契约型
    note: str = ""


_LOCKED: Tuple[ParamSpec, ...] = (
    ParamSpec("position_cap", "单票上限", "float", True, 0.10,
              ("运行", "单票上限"), "单票目标市值 ≤ 资金 × 此比例"),
    ParamSpec("total_pos_cap", "总仓位上限", "float", True, 0.80,
              ("组合", "总仓位上限"), "全部持仓合计 ≤ 资金 × 此比例"),
    ParamSpec("drawdown_line", "回撤减仓线", "float", True, 0.08,
              ("组合", "回撤减仓线"), "回撤跌破即触发减仓；填 9.99 = 不设机械止损"),
    ParamSpec("cut_ratio", "减仓比例", "float", True, 0.50,
              ("组合", "减仓比例"), "触发时卖出持仓的比例"),
    ParamSpec("fee", "手续费率", "float", True, 0.0003,
              ("组合", "手续费率"), "单边买入费率估算（万3 = 0.0003）"),
    ParamSpec("min_fee", "最低手续费", "float", True, 5.0,
              ("组合", "最低手续费"), "单笔最低收费（元）"),
    ParamSpec("hold_days", "回测持有交易日", "int", True, 10,
              ("信号", "回测持有交易日"), "信号回测的默认持有期（交易日）"),
    ParamSpec("top_n", "候选数量", "int", True, 5,
              ("信号", "候选数量"), "候选名单取前 N 只"),
    ParamSpec("t1_fill", "T+1 成交开关", "bool", False, True,
              None, "契约型：从 timing_guard.CONTRACT 原文解析，改契约就变指纹"),
    ParamSpec("price_cap", "高价上限", "float", False, 100.0,
              None, "契约型：universe.PRICE_CAP，收盘价 ≥ 此值剔除"),
    ParamSpec("board_exclude", "板块剔除清单", "board", False,
              {"北交所": True, "科创板": True, "ST": True},
              None, "契约型：universe.BOARD_FILTERS（北交所 / 科创板 / ST 三条开关）"),
    # 第六批·滑点建模新增（白名单 11 → 12）。默认 bps=0 = 现状口径，零改变。
    # 校验规则见 quant.core.slippage.validate：bps≠0 必须带 calibrated + n_samples，
    # 于是「随手填个系数」在入口就过不去。
    ParamSpec("slippage_model", "滑点模型", "json", True,
              '{"bps": 0.0, "mode": "prop", "sides": "both", "calibrated": false, "n_samples": 0}',
              ("执行成本", "滑点模型"), "由真实成交标定；bps≠0 必须带样本笔数（≥300）"),
)

PARAM_NAMES: Tuple[str, ...] = tuple(s.name for s in _LOCKED)
PARAM_BY_NAME: Dict[str, ParamSpec] = {s.name: s for s in _LOCKED}


def specs() -> Tuple[ParamSpec, ...]:
    """白名单全表（只读副本，调用方改不动）。"""
    return _LOCKED


def spec_of(param: str) -> ParamSpec:
    key = str(param or "").strip()
    key = key if key in PARAM_BY_NAME else str(param or "").strip().lower()
    if key not in PARAM_BY_NAME:
        raise ParamError("不在参数白名单里：%r（受管控的 12 个：%s）"
                         % (param, "、".join(PARAM_NAMES)))
    return PARAM_BY_NAME[key]


# ---------------------------------------------------------------------------
# 取值：配置型读 config.yaml，契约型读代码常量
# ---------------------------------------------------------------------------
def _read_config(cfg_path=None) -> dict:
    """读配置；读不到就返回空字典（各参数按模板默认值算）。"""
    from quant.core.config import load_config
    try:
        return load_config(cfg_path) if cfg_path else load_config()
    except FileNotFoundError:
        return {}


def _cfg_get(cfg: dict, dotted: str, default=None):
    from quant.core.config import get
    return get(cfg, dotted, default)


def ensure_paths() -> None:
    """把信号层 / 审计层 / src / 项目根挂进 sys.path（那两层都是平铺模块名）。"""
    for p in (str(SIGNALS_DIR), str(AUDIT_DIR), str(SRC_DIR), str(PROJECT_ROOT)):
        if p not in sys.path:
            sys.path.insert(0, p)


def _universe():
    """信号层的 universe 是平铺模块名，这里按需挂路径后导入。"""
    ensure_paths()
    import universe                                    # noqa: F401  （延迟导入避免循环）
    return universe


def _timing_contract() -> str:
    from quant.core.timing_guard import CONTRACT
    return str(CONTRACT)


def _contract_value(param: str):
    """契约型参数的当前值：从代码常量 / 契约原文里读，不另存一份。"""
    if param == "t1_fill":
        # 契约原文里写着「T+1开盘成交」= 开关开着；改成 T+0 就算口径变更，指纹会变。
        return "T+1开盘成交" in _timing_contract()
    if param == "price_cap":
        return float(_universe().PRICE_CAP)
    if param == "board_exclude":
        u = _universe()
        return {k: bool(v) for k, v in sorted(u.BOARD_FILTERS.items())}
    raise ParamError("未知的契约型参数：%r" % (param,))


def _coerce(spec: ParamSpec, raw) -> Any:
    """把配置里的值转成规范类型；转不了就当场报错，不猜。"""
    try:
        if spec.kind == "float":
            return float(raw)
        if spec.kind == "int":
            if isinstance(raw, bool):
                raise ValueError("布尔值不能当整数用")
            val = float(raw)
            if abs(val - round(val)) > 1e-9:
                raise ValueError("要整数，收到 %r" % (raw,))
            return int(round(val))
        if spec.kind == "bool":
            if isinstance(raw, bool):
                return raw
            text = str(raw).strip().lower()
            if text in ("true", "1", "yes", "on"):
                return True
            if text in ("false", "0", "no", "off"):
                return False
            raise ValueError("要布尔值，收到 %r" % (raw,))
        if spec.kind == "board":
            if not isinstance(raw, dict):
                raise ValueError("要字典，收到 %r" % (raw,))
            return {str(k): bool(v) for k, v in sorted(raw.items())}
        if spec.kind == "json":
            # 结构化参数（滑点模型）：校验后存**规范化 JSON 字符串**，
            # 指纹按字符串比 —— 字段顺序由 to_json 固定，不会因为写法不同判成两个值。
            from quant.core import slippage as _slip
            return _slip.validate_json(raw)
    except (TypeError, ValueError) as exc:
        raise ParamError("参数 %s（%s）取值不合法：%r —— %s" % (spec.name, spec.zh, raw, exc))
    raise ParamError("未知参数类型：%s" % spec.kind)


def resolve_params(cfg_path=None, cfg: Optional[dict] = None) -> Dict[str, Any]:
    """算出 12 个参数的**当前生效值**（配置型读配置，契约型读代码）。"""
    conf = cfg if cfg is not None else _read_config(cfg_path)
    out: Dict[str, Any] = {}
    for s in _LOCKED:
        if s.config_path is not None:
            raw = _cfg_get(conf, ".".join(s.config_path), None)
            out[s.name] = _coerce(s, s.default if raw is None else raw)
        else:
            out[s.name] = _coerce(s, _contract_value(s.name))
    return out


def _norm(value) -> Any:
    """归一化后再算指纹：浮点留 10 位，字典按键排序，避免 -0.0 / 0.8000000001 这类噪音。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        return float(round(value, 10)) + 0.0        # +0.0 把 -0.0 抹成 0.0
    if isinstance(value, int):
        return int(value)
    if isinstance(value, dict):
        return {str(k): _norm(v) for k, v in sorted(value.items())}
    return value


def fingerprint_of(values: Dict[str, Any]) -> str:
    """11 个值 → 一个短指纹（sha256 前 16 位）。只认这 11 个，别的一概不进指纹。"""
    payload = json.dumps({k: _norm(values[k]) for k in PARAM_NAMES},
                         ensure_ascii=False, sort_keys=True)
    return "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def fingerprint(cfg_path=None, cfg: Optional[dict] = None) -> str:
    return fingerprint_of(resolve_params(cfg_path=cfg_path, cfg=cfg))


# ---------------------------------------------------------------------------
# 人话翻译（哨兵值必须翻译，不能裸给数字）
# ---------------------------------------------------------------------------
def describe(param: str, value=None, values: Optional[Dict[str, Any]] = None) -> str:
    """把一个参数的当前值翻成一句人话。"""
    s = spec_of(param)
    val = values[s.name] if (value is None and values) else value
    if val is None:
        val = resolve_params().get(s.name)

    if s.name == "drawdown_line":
        v = float(val)
        if abs(v - SENTINEL_NO_STOP) < 1e-9:
            return "不设机械止损（哨兵 9.99，实盘触发不了）"
        return "回撤 %.1f%% 触发减仓" % (v * 100)
    if s.name == "position_cap":
        return "单票不超过总资金 %.1f%%" % (float(val) * 100)
    if s.name == "total_pos_cap":
        return "总仓位不超过 %.1f%%（留 %.1f%% 现金）" % (float(val) * 100,
                                                    (1 - float(val)) * 100)
    if s.name == "cut_ratio":
        return "触发时卖出持仓的 %.0f%%" % (float(val) * 100)
    if s.name == "fee":
        bps = float(val) * 10000
        return "手续费万%.1f（单边 %.4f%%）" % (bps, float(val) * 100)
    if s.name == "min_fee":
        return "每笔最低 %.2f 元" % float(val)
    if s.name == "hold_days":
        return "持有 %d 个交易日后结算" % int(val)
    if s.name == "top_n":
        return "候选名单取前 %d 只" % int(val)
    if s.name == "t1_fill":
        return "T+1 开盘成交" if val else "T+0 当日成交（契约已改，需重新登记）"
    if s.name == "price_cap":
        return "收盘价 ≥ %.2f 元的票剔除" % float(val)
    if s.name == "slippage_model":
        from quant.core import slippage as _slip
        return _slip.describe(val)
    if s.name == "board_exclude":
        on = [k for k, v in (val or {}).items() if v]
        off = [k for k, v in (val or {}).items() if not v]
        text = "剔除 " + ("、".join(on) if on else "（无）")
        if off:
            text += "；不剔 " + "、".join(off)
        return text
    return str(val)


# ---------------------------------------------------------------------------
# 表结构与审计枚举加宽
# ---------------------------------------------------------------------------
_BASELINE_DDL = """
CREATE TABLE IF NOT EXISTS param_baseline (
    param      TEXT PRIMARY KEY,          -- 参数键（与白名单一致）
    value_json TEXT NOT NULL,             -- 当前值（JSON，机器读）
    value_text TEXT NOT NULL,             -- 人话（哨兵值已翻译）
    writable   INTEGER NOT NULL,          -- 1 = 配置型可改；0 = 契约型只读
    source     TEXT NOT NULL,             -- 值从哪来（config 段/键 或 代码常量名）
    audit_seq  INTEGER NOT NULL,          -- 对应 audit_event.seq（账本是真相，本表只是缓存）
    by         TEXT NOT NULL,             -- 谁改的
    reason     TEXT NOT NULL,             -- 为什么改
    updated_at TEXT NOT NULL
)
"""

# audit_event 的 CHECK 枚举加宽（新增 PARAM_CHANGE）。
# SQLite 不支持 ALTER ... CHECK，只能重建表；重建时逐行原样搬运，
# 行数 / seq / 内容前后比对，任何一点不对就整笔回滚 —— 账本内容一个字节都不许变。
_ENUM_WIDEN_COLUMNS = ("seq", "ts", "event_type", "run_id", "payload")

_AUDIT_EVENT_DDL_TMPL = """
CREATE TABLE {name} (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         TEXT    NOT NULL,
    event_type TEXT    NOT NULL
               CHECK (event_type IN (
                   'SIGNAL', 'ORDER_SUBMIT', 'ORDER_FILL', 'ORDER_REJECT',
                   'ORDER_CANCEL', 'POSITION_CHANGE', 'CASH_CHANGE',
                   'RISK_ACTION', 'SNAPSHOT', 'PARAM_CHANGE')),
    run_id     TEXT    NOT NULL,
    payload    TEXT    NOT NULL
)
"""

_INDEX_SQL = (
    "CREATE INDEX IF NOT EXISTS idx_audit_event_run ON audit_event(run_id, seq)",
    "CREATE INDEX IF NOT EXISTS idx_audit_event_type ON audit_event(event_type, seq)",
    "CREATE INDEX IF NOT EXISTS idx_audit_event_ts ON audit_event(ts)",
)


def _table_sql(conn: sqlite3.Connection, name: str) -> Optional[str]:
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()
    return row[0] if row else None


def _snapshot_events(conn: sqlite3.Connection) -> List[Tuple]:
    cols = ", ".join(_ENUM_WIDEN_COLUMNS)
    return [tuple(r) for r in conn.execute("SELECT %s FROM audit_event ORDER BY seq" % cols)]


def widen_audit_event_enum(conn: sqlite3.Connection) -> bool:
    """确保 audit_event 的 event_type 枚举包含 PARAM_CHANGE。

    返回 True 表示这次真的重建了表（老库升级），False 表示本来就够宽。
    幂等：连跑两次第二次不会动表。
    """
    ddl = _table_sql(conn, "audit_event")
    if ddl is None or "PARAM_CHANGE" in ddl:
        return False

    before = _snapshot_events(conn)
    max_seq_before = max([r[0] for r in before], default=0)

    tmp = "audit_event__widen"
    conn.execute("DROP TABLE IF EXISTS %s" % tmp)
    with conn:                                     # 单事务：要么整笔搬完，要么原样不动
        conn.execute(_AUDIT_EVENT_DDL_TMPL.format(name=tmp))
        conn.execute(
            "INSERT INTO %s (%s) SELECT %s FROM audit_event"
            % (tmp, ", ".join(_ENUM_WIDEN_COLUMNS), ", ".join(_ENUM_WIDEN_COLUMNS)))
        conn.execute("DROP TABLE audit_event")
        conn.execute("ALTER TABLE %s RENAME TO audit_event" % tmp)
        for sql in _INDEX_SQL:
            conn.execute(sql)

    after = _snapshot_events(conn)
    if after != before or max([r[0] for r in after], default=0) != max_seq_before:
        raise ParamError(
            "audit_event 枚举加宽后账本内容对不上（前 %d 行 / 后 %d 行），已回滚，请人工检查"
            % (len(before), len(after)))
    log.warning("audit_event 枚举已加宽（新增 PARAM_CHANGE）：搬运 %d 行，逐行比对一致", len(after))
    return True


def init_schema(conn: sqlite3.Connection) -> None:
    """建 param_baseline（幂等），顺带把 audit_event 的枚举加宽到含 PARAM_CHANGE。"""
    ensure_paths()
    import audit_store                                  # 平铺模块名（audit 目录已挂好）
    audit_store.init_schema(conn)
    widen_audit_event_enum(conn)
    conn.executescript(_BASELINE_DDL)
    conn.commit()


def connect(db_path: Optional[str] = None) -> sqlite3.Connection:
    p = Path(db_path) if db_path else (PROJECT_ROOT / DEFAULT_DB_REL)
    p.parent.mkdir(parents=True, exist_ok=True)
    return sqlite3.connect(str(p))


def _now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).astimezone().replace(microsecond=0).isoformat()


# ---------------------------------------------------------------------------
# 基线读写
# ---------------------------------------------------------------------------
def _baseline_rows(conn: sqlite3.Connection) -> Dict[str, dict]:
    try:
        cur = conn.execute("SELECT * FROM param_baseline")
    except sqlite3.Error:
        return {}
    out = {}
    for row in cur:
        keys = [d[0] for d in cur.description]
        rec = dict(zip(keys, row))
        out[rec["param"]] = rec
    return out


def _baseline_values(rows: Dict[str, dict]) -> Dict[str, Any]:
    vals = {}
    for name, rec in rows.items():
        try:
            vals[name] = json.loads(rec["value_json"])
        except (TypeError, ValueError):
            raise BaselineTampered("param_baseline.%s 的 value_json 不是合法 JSON：%r"
                                   % (name, rec.get("value_json")))
    return vals


def _baseline_fingerprint(rows: Dict[str, dict]) -> Optional[str]:
    """从基线表自己重算一份指纹；表里不全（缺参数）返回 None。"""
    vals = _baseline_values(rows)
    if set(vals) != set(PARAM_NAMES):
        return None
    return fingerprint_of(vals)


def _save_baseline(conn: sqlite3.Connection, values: Dict[str, Any], seq: int,
                   by: str, reason: str) -> None:
    now = _now_iso()
    for s in _LOCKED:
        conn.execute(
            "INSERT OR REPLACE INTO param_baseline "
            "(param, value_json, value_text, writable, source, audit_seq, by, reason, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            (s.name,
             json.dumps(_norm(values[s.name]), ensure_ascii=False, sort_keys=True),
             describe(s.name, values[s.name], values),
             1 if s.writable else 0,
             ("config:%s" % ".".join(s.config_path)) if s.config_path else "code",
             int(seq), str(by), str(reason), now))
    conn.commit()


# 能定住基线的两类事件：apply（改值）与 baseline（首次建基线）。
# drift（越权改动被拦）与 baseline_tampered（基线被篡改）是**告警**，它们不刷新基线，
# 所以核对基线时要把这两类跳过 —— 否则一次告警就会把基线链条读成「空指纹」。
_BASELINE_ACTIONS = ("apply", "baseline", "baseline_extend")


def _last_param_event(conn: sqlite3.Connection) -> Optional[dict]:
    """账本里最后一条**定基线**的事件（apply / baseline）；账本 append-only，最后一条就是真相。"""
    try:
        cur = conn.execute(
            "SELECT seq, ts, payload FROM audit_event WHERE event_type='PARAM_CHANGE' "
            "ORDER BY seq DESC LIMIT 200")
    except sqlite3.Error:
        return None
    for seq, ts, raw in cur:
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError):
            continue
        if payload.get("action") in _BASELINE_ACTIONS:
            return {"seq": int(seq), "ts": ts, "payload": payload}
    return None


def _append_event(conn: sqlite3.Connection, payload: dict) -> int:
    ensure_paths()
    import audit_env
    import audit_store
    return audit_store.append(audit_env.EVENT_PARAM_CHANGE, GUARD_RUN_ID, payload, conn=conn)


# ---------------------------------------------------------------------------
# 写配置（apply_upgrade 用）
# ---------------------------------------------------------------------------
_VALUE_RE = re.compile(r"^(\s*)(%s)\s*:(.*)$")


def _format_scalar(spec: ParamSpec, value) -> str:
    if spec.kind == "float":
        return repr(float(value))
    if spec.kind == "int":
        return str(int(value))
    if spec.kind == "json":
        # 写成一行的单引号字符串，set_config_value 才能「精确改一行」；
        # YAML 单引号里 '' 表示一个单引号，而规范化 JSON 本身不含单引号，安全。
        return "'" + str(value).replace("'", "''") + "'"
    raise ParamError("参数 %s 不是标量，不能写进配置文件" % spec.name)


def set_config_value(text: str, section: str, key: str, value_text: str) -> str:
    """在 YAML 文本里精确改一个 `段.键` 的值，注释与缩进原样保留。

    找不到段或键就当场报错（不猜位置、不追加到别处——写错地方比写错值更危险）。
    """
    lines = text.splitlines()
    sec_re = re.compile(r"^%s\s*:\s*(#.*)?$" % re.escape(section))
    sec_at = None
    for i, line in enumerate(lines):
        if sec_re.match(line):
            sec_at = i
            break
    if sec_at is None:
        raise ParamError("配置文件里找不到段「%s:」，拒绝写入" % section)

    key_re = re.compile(r"^(\s+)(%s)\s*:(.*)$" % re.escape(key))
    for i in range(sec_at + 1, len(lines)):
        line = lines[i]
        if not line.strip():
            continue
        if not line.startswith((" ", "\t")):
            break                                   # 到了下一个顶层段
        m = key_re.match(line)
        if m:
            tail = ""
            raw = m.group(3)
            hash_at = raw.find("#")
            if hash_at >= 0:
                tail = "  " + raw[hash_at:].strip()
            lines[i] = "%s%s: %s%s" % (m.group(1), key, value_text, tail)
            return "\n".join(lines) + ("\n" if text.endswith("\n") else "")
    raise ParamError("段「%s」里找不到键「%s:」，拒绝写入（避免把值写到别处）"
                     % (section, key))


def _write_config(param: str, value, cfg_path=None) -> Path:
    s = spec_of(param)
    if s.config_path is None:
        raise ParamError("参数 %s（%s）是契约型：值由代码常量决定，不能通过 apply_upgrade 改。"
                         "要改必须走代码变更，改完守卫会要求重新登记基线。" % (s.name, s.zh))
    path = Path(cfg_path) if cfg_path else (PROJECT_ROOT / USER_CONFIG_NAME)
    if not path.exists():
        if not path.parent.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(str(PROJECT_ROOT / TEMPLATE_NAME), str(path))

    text = path.read_text(encoding="utf-8")
    new_text = set_config_value(text, s.config_path[0], s.config_path[1],
                                _format_scalar(s, value))
    path.write_text(new_text, encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# ② 唯一合法入口
# ---------------------------------------------------------------------------
def apply_upgrade(param: str, old, new, reason: str, by: str, *,
                  cfg_path=None, db: Optional[str] = None,
                  conn: Optional[sqlite3.Connection] = None) -> dict:
    """改参数的唯一合法路径：校验 → 写配置 → 刷新基线 → 审计留痕（一步完成）。

    old / new 必须是值本身（不是字符串）：old 用来防「你以为改的是 A，其实当前已经是 B」。
    reason / by 必填：账本要能回答「谁、为什么」。
    """
    s = spec_of(param)
    if not s.writable:
        raise ParamError("参数 %s（%s）是契约型/只读，apply_upgrade 不能改它" % (s.name, s.zh))
    reason = str(reason or "").strip()
    by = str(by or "").strip()
    if not reason:
        raise ParamError("reason 必填：账本要能回答「为什么改」，不接受空理由")
    if not by:
        raise ParamError("by 必填：账本要能回答「谁改的」")

    before = resolve_params(cfg_path=cfg_path)
    cur = before[s.name]
    new_norm = _coerce(s, new)
    old_norm = _coerce(s, old)
    if _norm(cur) != _norm(old_norm):
        raise ParamError("old 与当前值不符：当前 %s = %r，传进来的 old = %r"
                         "（先看 qs.py params status，别拿旧印象改参）"
                         % (s.name, cur, old))
    if _norm(new_norm) == _norm(cur):
        raise ParamError("新值和旧值一样（%r），没有变化就不用登记" % (new,))

    own = conn is None
    use = conn if conn is not None else connect(db)
    try:
        init_schema(use)
        _write_config(s.name, new_norm, cfg_path)
        after = resolve_params(cfg_path=cfg_path)
        if _norm(after[s.name]) != _norm(new_norm):
            raise ParamError("写进配置后读回来是 %r，不等于要改的 %r —— 配置可能被写坏，已中止"
                             % (after[s.name], new_norm))

        payload = {
            "action": "apply",
            "param": s.name, "zh": s.zh,
            "old": _norm(cur), "new": _norm(after[s.name]),
            "old_text": describe(s.name, cur), "new_text": describe(s.name, after[s.name]),
            "reason": reason, "by": by,
            "fingerprint_before": fingerprint_of(before),
            "fingerprint_after": fingerprint_of(after),
            "source": ("config:%s.%s" % (s.config_path[0], s.config_path[1]))
                      if s.config_path else "code",
        }
        seq = _append_event(use, payload)            # 账本先落（它是真相）
        _save_baseline(use, after, seq, by, reason)  # 基线跟着账本走
        log.warning("参数变更已登记：%s %r → %r（by=%s，seq=%d，指纹 %s → %s）",
                    s.name, cur, after[s.name], by, seq,
                    payload["fingerprint_before"], payload["fingerprint_after"])
        return {"param": s.name, "zh": s.zh, "old": cur, "new": after[s.name],
                "audit_seq": seq, "fingerprint_before": payload["fingerprint_before"],
                "fingerprint_after": payload["fingerprint_after"],
                "by": by, "reason": reason, "text": describe(s.name, after[s.name])}
    finally:
        if own:
            use.close()


# ---------------------------------------------------------------------------
# ③ 运行时指纹守卫
# ---------------------------------------------------------------------------
def _default_value(name: str) -> Any:
    """白名单里登记的代码默认值（经 _coerce 规范化，和 resolve_params 同一种形态）。"""
    s = PARAM_BY_NAME[name]
    return _coerce(s, s.default)


def _diff(baseline_values: Dict[str, Any], now: Dict[str, Any]) -> List[dict]:
    out = []
    for s in _LOCKED:
        b = _norm(baseline_values.get(s.name))
        n = _norm(now.get(s.name))
        if b != n:
            out.append({"param": s.name, "zh": s.zh,
                        "baseline": b, "current": n,
                        "baseline_text": (describe(s.name, b) if b is not None else None),
                        "current_text": describe(s.name, n)})
    return out


def guard_params(layer: str, *, cfg: Optional[dict] = None, cfg_path=None,
                 db: Optional[str] = None, conn: Optional[sqlite3.Connection] = None,
                 run_id: Optional[str] = None) -> dict:
    """运行前守卫：当前 11 个参数的指纹必须与基线一致，否则拒绝运行。

    一致性链条（任一环断了都拒绝，不打折）：
      ① 账本里有最后一条 PARAM_CHANGE 事件吗？（没有 → 先建基线，放行）
      ② 基线表重算的指纹 == 那条事件的 fingerprint_after 吗？
         （不等 → 基线表被人直接改过 → BaselineTampered）
      ③ 当前配置重算的指纹 == 基线指纹吗？
         （不等 → 有人绕过入口改了参数 → 留痕 + ParamDrift）

    返回 {"status", "fingerprint", "params", "layer"}；不一致时抛异常。
    """
    use = conn if conn is not None else connect(db)
    try:
        init_schema(use)
        now = resolve_params(cfg_path=cfg_path, cfg=cfg)
        fp_now = fingerprint_of(now)
        rows = _baseline_rows(use)
        last = _last_param_event(use)
        who = "run:%s" % (run_id or layer)

        if not rows and last is None:
            payload = {"action": "baseline", "by": who,
                       "reason": "首次运行自动建立基线（无基线则无从比对）",
                       "fingerprint_after": fp_now,
                       "values": {k: _norm(now[k]) for k in PARAM_NAMES},
                       "text": {s.name: describe(s.name, now[s.name]) for s in _LOCKED}}
            seq = _append_event(use, payload)
            _save_baseline(use, now, seq, who, payload["reason"])
            log.info("参数守卫[%s]：无既有基线，已建立基线 %s（seq=%d，11 项）",
                     layer, fp_now, seq)
            return {"status": "baseline", "fingerprint": fp_now,
                    "params": len(PARAM_NAMES), "layer": layer, "audit_seq": seq}

        if last is None:
            payload = {"action": "baseline_tampered", "by": who,
                       "reason": "基线表有记录但账本里没有任何 PARAM_CHANGE 事件",
                       "fingerprint_baseline": _baseline_fingerprint(rows),
                       "fingerprint_current": fp_now}
            _append_event(use, payload)
            raise BaselineTampered(
                "参数基线表有记录，但审计账本里一条 PARAM_CHANGE 都没有 —— "
                "基线是伪造的，拒绝运行（先查谁写的 param_baseline）")

        # ── 白名单扩容的合法登记（代码里新增受管参数时的唯一出路） ──
        # 不加这一环，任何一次「新增受管参数」都会把系统判成基线被篡改 ——
        # 机制就变成「加一次参数、修一次库」的易碎品。条件卡死到三条，缺一条就按篡改办：
        #   ① 基线表缺某些白名单参数；
        #   ② 账本最后一条基线事件的 values 里**也**缺这些参数（说明不是被人删表行）；
        #   ③ 这些新参数当前值 == 代码默认值（不许一上来就带非默认值混进白名单）。
        # 另外：其余已有参数必须与账本记录逐项一致（扩容不许夹带改值）。
        missing = [n for n in PARAM_NAMES if n not in rows]
        if missing:
            ledger_vals = dict(last["payload"].get("values") or {})
            resurrected = [n for n in missing if n in ledger_vals]      # 账本登记过、表里没了
            added = [n for n in missing if n not in ledger_vals]        # 两边都没有 = 代码新增
            changed = [n for n in ledger_vals
                       if n in rows and _norm(now.get(n)) != _norm(ledger_vals.get(n))]
            nondefault = [n for n in added
                          if _norm(now.get(n)) != _norm(_default_value(n))]
            if resurrected or changed or nondefault:
                payload = {"action": "baseline_tampered", "by": who,
                           "reason": "基线表缺参数，且不满足「纯扩容」的三个条件",
                           "missing": missing, "resurrected": resurrected,
                           "changed_with_missing": changed, "nondefault_new": nondefault,
                           "fingerprint_current": fp_now, "ledger_seq": last["seq"]}
                _append_event(use, payload)
                raise BaselineTampered(
                    "基线表缺参数 %s，但这次不是「纯扩容」：%s。"
                    "账本是唯一真相，拒绝运行。" % (
                        "、".join(missing),
                        "；".join(filter(None, [
                            ("账本登记过却被删掉：" + "、".join(resurrected)) if resurrected else "",
                            ("扩容同时改了已有参数：" + "、".join(changed)) if changed else "",
                            ("新参数不是默认值：" + "、".join(nondefault)) if nondefault else ""]))))
            payload = {"action": "baseline_extend", "by": who,
                       "reason": "白名单扩容：新增受管参数 %s，取代码默认值（不改变任何既有参数）"
                                 % "、".join(added),
                       "added": added,
                       "values": {k: _norm(now[k]) for k in PARAM_NAMES},
                       "fingerprint_before": last["payload"].get("fingerprint_after"),
                       "fingerprint_after": fp_now}
            seq = _append_event(use, payload)
            _save_baseline(use, now, seq, who, payload["reason"])
            log.warning("参数守卫[%s]：白名单扩容已登记 +%s（%d → %d 项，seq=%d，指纹 %s → %s）",
                        layer, "、".join(added), len(ledger_vals), len(PARAM_NAMES), seq,
                        payload["fingerprint_before"], fp_now)
            return {"status": "extend", "fingerprint": fp_now,
                    "params": len(PARAM_NAMES), "layer": layer, "audit_seq": seq,
                    "added": added}

        fp_base = _baseline_fingerprint(rows)
        fp_ledger = last["payload"].get("fingerprint_after")
        if fp_base is None or fp_base != fp_ledger:
            payload = {"action": "baseline_tampered", "by": who,
                       "reason": "基线表重算指纹与账本最后一条变更事件不一致",
                       "fingerprint_baseline": fp_base,
                       "fingerprint_ledger": fp_ledger,
                       "fingerprint_current": fp_now,
                       "ledger_seq": last["seq"]}
            _append_event(use, payload)
            raise BaselineTampered(
                "参数基线被篡改：基线表算出 %s，账本（seq=%d）记的是 %s。"
                "账本是唯一真相，拒绝运行。"
                "（若刚把代码回退到「白名单更少」的版本，也会命中这里 —— 回退属于口径变更，"
                "同样要重新登记基线。）" % (fp_base, last["seq"], fp_ledger))

        if fp_now != fp_base:
            diffs = _diff(_baseline_values(rows), now)
            payload = {"action": "drift", "by": who,
                       "reason": "参数被绕过 apply_upgrade 改动",
                       "fingerprint_baseline": fp_base, "fingerprint_current": fp_now,
                       "diff": diffs}
            _append_event(use, payload)
            detail = "；".join("%s（%s）基线 %r → 当前 %r" % (d["param"], d["zh"], d["baseline"], d["current"])
                              for d in diffs)
            raise ParamDrift(
                "参数与基线不一致，且没有走合法入口（apply_upgrade）：%s。"
                "已留痕到 audit_event，本次 %s 拒绝运行。" % (detail, layer))

        log.info("参数守卫[%s]：通过，指纹 %s（%d 项与基线一致）", layer, fp_now, len(PARAM_NAMES))
        return {"status": "pass", "fingerprint": fp_now,
                "params": len(PARAM_NAMES), "layer": layer,
                "ledger_seq": last["seq"]}
    finally:
        if conn is None:
            use.close()


# ---------------------------------------------------------------------------
# 只读视图（CLI / 看板 / 自检用）
# ---------------------------------------------------------------------------
def status(cfg_path=None, db: Optional[str] = None) -> dict:
    """当前值 + 人话 + 与基线是否一致（不抛错，供命令行展示）。"""
    use = connect(db)
    try:
        init_schema(use)
        now = resolve_params(cfg_path=cfg_path)
        fp_now = fingerprint_of(now)
        rows = _baseline_rows(use)
        last = _last_param_event(use)
        fp_base = _baseline_fingerprint(rows)
        fp_ledger = (last or {}).get("payload", {}).get("fingerprint_after")
        # 扩容待登记：基线表缺参数，但账本里也没有这些参数（= 代码新增，不是被删），
        # 且当前值就是代码默认值。此时**不是篡改**，下一次运行会自动登记。
        # 只读视图必须和 guard 的判断对齐，否则 CLI 会吓人（明明没事却报「可疑」）。
        missing = [n for n in PARAM_NAMES if n not in rows]
        ledger_vals = (last or {}).get("payload", {}).get("values") or {}
        pending_extend = [n for n in missing if n not in ledger_vals]
        if not rows and last is None:
            state = "no_baseline"          # 还没人跑过守卫：不是篡改，是空白
        elif (missing and pending_extend == missing and not
              [n for n in ledger_vals if n in rows and _norm(now.get(n)) != _norm(ledger_vals.get(n))]
              and not [n for n in missing if _norm(now.get(n)) != _norm(_default_value(n))]):
            state = "need_extend"          # 纯扩容：下次运行自动登记
        elif fp_base is None or fp_base != fp_ledger:
            state = "baseline_tampered"
        elif fp_now != fp_base:
            state = "drift"
        else:
            state = "pass"
        diffs = _diff(_baseline_values(rows), now) if rows else []
        items = [{"param": s.name, "zh": s.zh, "value": _norm(now[s.name]),
                  "text": describe(s.name, now[s.name]), "writable": s.writable,
                  "source": ("config:%s.%s" % s.config_path) if s.config_path else "code"}
                 for s in _LOCKED]
        return {"state": state, "fingerprint": fp_now, "baseline": fp_base,
                "pending_extend": pending_extend,
                "ledger_fingerprint": fp_ledger, "ledger_seq": (last or {}).get("seq"),
                "diff": diffs, "items": items}
    finally:
        use.close()


def history(limit: int = 20, db: Optional[str] = None) -> List[dict]:
    """账本里的参数事件（新→旧）。"""
    use = connect(db)
    try:
        init_schema(use)
        cur = use.execute(
            "SELECT seq, ts, payload FROM audit_event WHERE event_type='PARAM_CHANGE' "
            "ORDER BY seq DESC LIMIT ?", (int(limit),))
        out = []
        for seq, ts, payload in cur:
            try:
                data = json.loads(payload)
            except (TypeError, ValueError):
                data = {"_raw": payload}
            data["seq"] = seq
            data["ts"] = ts
            out.append(data)
        return out
    finally:
        use.close()
