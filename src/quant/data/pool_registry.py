# -*- coding: utf-8 -*-
"""池注册表（pool-registry-0.1.0，2026-10-26 巡检清单 C-1「三个池不是同一个池」）。

【要治的病】
同一个系统里同时存在三套「股票池」，各自都能被当成"池"来讲，但谁也不是谁：

  · 展示池   前端静态代码表 ui/src/data/stockList.ts ⇒ **只用来画页面**
             （沪主板+深主板+创业板，**不含科创板/北交所，不是全 A**）
  · 研究样本  有复权因子历史（adj_factor）⇒ 回测能真正覆盖的范围
  · 日更池    最近信号日实际取到行情（signal_quote）⇒ 引擎当天的输入

三套数字都对，但被混着引用：页面写「全市场 N」，回测说「池 300 只」，
新鲜度说「M 行」，报告里一凑就成了"标的池 N 只，回测 M 只"——没人能对上账。
真正的病不是三个数字，是**没有一个地方说明"哪个是决策输入、哪个只是展示"**。

⚠️ 这里**故意不写只数**。铁律 2 要求 size 实测，写死在文档里就是第二份口径：
本段旧文案曾把 display/research/daily 三个数写死，结果自己先漂了。要今天的数，
读注册表或跑 `--print`。
（2026-11-13 教训：当时为了"更正"旧文案，把 display 写成实测的 4935 —— 而那个
"实测"出自本模块一个漏数首行的计数器，真值是 4936，表头一直是对的。
**拿一个有缺陷的量具去校正文档，只会把缺陷写进文档。** 所以这里连"更正后的数"也不写。）

【本模块的口径】
四个池，每个池带 role，role 决定它能不能当决策输入：

  pool_id     role        title      is_decision_input
  display     display     展示池      0   只画页面，永不进选股/回测/模拟盘
  research    research    研究样本    0   回测的可用上限（有复权历史才算数）
  daily       live        日更池      1   当日引擎实际吃到的标的
  authority   authority   权威池      1   **唯一权威** = daily ∩ research

注意 daily 池的 **role 是 `live`**（`POOL_DAILY`），`daily` 只是 pool_id；
`--check` 的决策输入白名单认的也是 ("authority", "live")。

为什么权威池是 daily ∩ research 而不是"沪深300 300 只"：
  · 只有**当天真的取到行情**的票，引擎才可能给它打分（daily 是必要条件）；
  · 只有**有复权历史**的票，它产生的结论才能被回测检验（research 是必要条件）；
  · 两条都满足的集合，才是「今天说得出、明天验得了」的那批票。
  拿成分股 300 只当池 = 把 43 只今天没数据/没历史的票也算进分母，候选率、覆盖率全部虚高。

【铁律】
1. 池定义**只出自本模块**（`build()` 落库 → `pool_registry` / `pool_registry_member`），
   任何页面、报告、脚本要报池大小，一律读注册表，不许自己数一遍。
2. 每个池的 size 是**实测出来的**（COUNT 出来的），不是写死的常量。
3. 派生池（authority）必须能被重算复现：`rebuild` 后 member_hash 不变，否则就是漂移。
4. 拿不到就说拿不到：display 池需要外部行情源，离线时 size=NULL（`size_known=0`），
   不拿历史值冒充今天。

【用法】
  python -m quant.data.pool_registry --build          # 重算并落库
  python -m quant.data.pool_registry --check          # 自洽性核验（不一致 exit 1）
  python -m quant.data.pool_registry --json data/pool_registry.json
  python -m quant.data.pool_registry --print          # 人读版

【挂载点】
  · auto_daily.bat 日更末尾（信号跑完之后）
  · tools/freshness_gate.py（顺带刷新）
  · ui/scripts/audit.mjs 判据 E19（读 data/pool_registry.json 核一致性）
  · src/quant/audit/verify_audit.py 判据 A18（库内自洽）
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

__all__ = [
    "POOL_REGISTRY_VERSION",
    "POOL_DISPLAY",
    "POOL_RESEARCH",
    "POOL_DAILY",
    "POOL_AUTHORITY",
    "POOL_ORDER",
    "POOL_META",
    "ensure_schema",
    "build",
    "read",
    "authority_codes",
    "consistency",
    "to_json",
    "default_db_path",
]

POOL_REGISTRY_VERSION = "pool-registry-0.1.0"

POOL_DISPLAY = "display"
POOL_RESEARCH = "research"
POOL_DAILY = "daily"
POOL_AUTHORITY = "authority"

POOL_ORDER = (POOL_AUTHORITY, POOL_DAILY, POOL_RESEARCH, POOL_DISPLAY)

POOL_META: Dict[str, Dict[str, object]] = {
    POOL_AUTHORITY: {
        "role": "authority",
        "title": "权威池",
        "is_decision_input": 1,
        "derivable": True,
        "source": "daily ∩ research（当日有行情 且 有复权历史）",
        "desc": ("唯一权威池。选股候选、回测样本、模拟盘建仓都只认这一个池。"
                 "= 最近信号日实际取到行情的代码 ∩ 有复权因子历史的代码。"),
        "consumers": "signal_pipeline(来源=registry) / backtest / paper",
    },
    POOL_DAILY: {
        "role": "live",
        "title": "日更池",
        "is_decision_input": 1,
        "derivable": True,
        "source": "signal_quote 最近信号日的代码集合",
        "desc": ("引擎当天真正吃到的标的：当日取到行情、过了准入过滤。"
                 "它是权威池的必要条件之一，但不等于权威池（可能有票没复权历史）。"),
        "consumers": "signal_pipeline / 新鲜度闸门",
    },
    POOL_RESEARCH: {
        "role": "research",
        "title": "研究样本",
        "is_decision_input": 0,
        "derivable": True,
        "source": "adj_factor 全部有复权因子记录的代码集合",
        "desc": ("回测能真正覆盖的范围：有复权历史才谈得上算收益。"
                 "它是权威池的另一个必要条件；它的历史残留代码（早年被换掉的票）"
                 "不进权威池，但保留在这里供研究。"),
        "consumers": "backtest / 研究报告",
    },
    POOL_DISPLAY: {
        "role": "display",
        "title": "展示池",
        "is_decision_input": 0,
        "derivable": True,
        "source": "前端静态代码表 ui/src/data/stockList.ts（沪主板+深主板+创业板）",
        "desc": ("只用于「全市场 / 选股库」页面遍历的全量名单（只数见 size 列，实测）。"
                 "**永远不是决策输入**：它不含科创板/北交所，也不是引擎当天的输入，"
                 "更不是有复权历史的范围。任何报告把它的只数当「标的池大小」都是错的。"),
        "consumers": "ui 全市场页面（只读展示）",
    },
}


# ---------------------------------------------------------------------------
# 基础
# ---------------------------------------------------------------------------

def _root() -> Path:
    return Path(__file__).resolve().parents[3]


def default_db_path() -> str:
    env = os.environ.get("QS_DB_PATH")
    if env:
        return env
    return str(_root() / "data" / "quant_data.db")


def _connect(db_path: Optional[str] = None) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path or default_db_path())
    conn.row_factory = sqlite3.Row
    return conn


def _now() -> str:
    return datetime.now().replace(microsecond=0).isoformat(sep=" ")


def _hash(codes: Sequence[str]) -> str:
    """成员指纹：排序后拼接取 sha1 前 16 位。空池给固定值 'empty'。"""
    items = sorted({str(c).strip() for c in codes if str(c).strip()})
    if not items:
        return "empty"
    return hashlib.sha1("\n".join(items).encode("utf-8")).hexdigest()[:16]


SCHEMA = """
CREATE TABLE IF NOT EXISTS pool_registry (
    pool_id           TEXT PRIMARY KEY,
    role              TEXT NOT NULL,
    title             TEXT NOT NULL,
    source            TEXT NOT NULL DEFAULT '',
    size              INTEGER,
    size_known        INTEGER NOT NULL DEFAULT 1,
    as_of             TEXT,
    is_decision_input INTEGER NOT NULL DEFAULT 0,
    is_authority      INTEGER NOT NULL DEFAULT 0,
    member_hash       TEXT,
    note              TEXT DEFAULT '',
    updated_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pool_registry_member (
    pool_id TEXT NOT NULL,
    code    TEXT NOT NULL,
    name    TEXT DEFAULT '',
    PRIMARY KEY (pool_id, code)
);
CREATE INDEX IF NOT EXISTS idx_pool_member_code ON pool_registry_member(code);
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


# ---------------------------------------------------------------------------
# 各池实测
# ---------------------------------------------------------------------------

def _latest_signal_day(conn: sqlite3.Connection) -> Optional[str]:
    try:
        row = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()
        return row[0] if row and row[0] else None
    except sqlite3.Error:
        return None


def _signal_block(conn: sqlite3.Connection) -> Dict[str, object]:
    """把「引擎最新一批荐股」写进快照（2026-10-26 #3 双引擎）。

    为什么放进池注册表而不是另开一份文件：
      权威池回答"我们看哪些票"，这批 run 回答"我们据此选了哪几只" —— 是同一个
      决策的两半。分成两份文件，就会出现"池是今天的、名单是上周的"这种没人看得出的错位。
      健康体检（H21）与审计（E20）都读这一处，不各自去开库。
    """
    try:
        row = conn.execute(
            "SELECT run_id, trade_date, created_at, signal_version, universe_size, "
            "row_count FROM signal_run ORDER BY trade_date DESC, created_at DESC LIMIT 1"
        ).fetchone()
    except sqlite3.Error:
        return {"absent": True, "reason": "no-signal-run-table"}
    if not row:
        return {"absent": True, "reason": "no-run"}
    run_id, day, created, ver, uni, rows = row
    try:
        tradable = conn.execute(
            "SELECT COUNT(*) FROM signal_row WHERE run_id=? AND tradable=1", (run_id,)
        ).fetchone()[0]
    except sqlite3.Error:
        tradable = None
    return {
        "absent": False,
        "runId": run_id,
        "day": day,
        "createdAt": created,
        "signalVersion": ver,
        "universeSize": uni,
        "rowCount": rows,
        "tradable": tradable,
    }


def _codes_daily(conn: sqlite3.Connection, day: Optional[str] = None) -> Tuple[List[str], Dict[str, str], Optional[str]]:
    """日更池：signal_quote 最近信号日的代码 + 名称。"""
    if day is None:
        day = _latest_signal_day(conn)
    if not day:
        return [], {}, None
    try:
        rows = _rows_as_dict(conn.execute(
            "SELECT code, MAX(name) AS name FROM signal_quote WHERE trade_date=? "
            "GROUP BY code ORDER BY code", (day,)))
    except sqlite3.Error:
        return [], {}, day
    codes = [str(r["code"]) for r in rows]
    names = {str(r["code"]): str(r["name"] or "") for r in rows}
    return codes, names, day


def _codes_research(conn: sqlite3.Connection) -> List[str]:
    """研究样本：adj_factor 里有复权记录的代码。"""
    try:
        rows = conn.execute("SELECT DISTINCT code FROM adj_factor ORDER BY code").fetchall()
    except sqlite3.Error:
        return []
    return [str(r[0]) for r in rows]


DISPLAY_POOL_FILE = "display_pool.json"


def _display_size_from_stocklist(path: Optional[str] = None) -> Tuple[Optional[int], str]:
    """展示池只数 = 前端静态代码表 `ui/src/data/stockList.ts` 的条目数。

    为什么从这张表数，而不是去网上拉：
      · 这张表**就是**页面「全市场」实际遍历的那份名单（`ALL_STOCKS.filter(...)`），
        拉网上数据得到的是另一份名单，数出来是另一个数 —— 那正是本次要治的病；
      · 它是离线文件，同一天跑一百次都是同一个数，可复现、可审计；
      · 它的边界明确写在自己头部：沪主板 + 深主板 + 创业板，**不含科创板/北交所**。

    ⚠️ 它叫「全市场」但**不是全 A 股**（全 A 只数见 data/market_total.json，实测）。
       拿展示池只数当分母算覆盖率会系统性偏高 —— 这句话必须留在注册表里，不能只留在注释里。
       这里同样不写死只数：要今天的数，跑 `--print` 或读注册表。
    """
    p = Path(path) if path else (_root() / "ui" / "src" / "data" / "stockList.ts")
    if not p.exists():
        return None, "前端静态代码表不在（%s）" % p
    try:
        text = p.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None, "前端静态代码表读不出来（%s）" % p
    # 与页面**同口径**：ALL_STOCKS = RAW.split('\n').filter(Boolean)（stockList.ts:4972）。
    #
    # 【2026-11-13 修 off-by-one】旧写法拿 `^\d{6}\t` 扫**整个文件**的每一行，
    # 而 RAW 的**第一行与 `const RAW = ` 声明同行**（605599 菜百股份）——
    # 那一行行首是 const，不是代码 ⇒ 永远漏数第一只。
    # 实测后果：页面遍历 4936 只，注册表却报 display=4935（沪主板 1845 被数成 1844）。
    # 表头写的 4936 一直是对的，错的是这里；而「注册表分母 ≠ 页面实际遍历的名单」
    # 正是本模块开头要治的那个病，等于自己又犯了一遍。
    # 改为先取出模板串内容再逐行计数，与页面读的是同一段文本。
    m = re.search(r"const\s+RAW\s*=\s*`(.*?)`", text, re.S)
    if not m:
        return None, "前端静态代码表里找不到 RAW 模板串（格式变了，计数口径需同步）"
    pat = re.compile(r"^\d{6}\t")
    n = sum(1 for line in m.group(1).split("\n") if pat.match(line))
    return (n or None), ""


MARKET_TOTAL_MAX_AGE_DAYS = 7


def _market_total_read() -> Tuple[Optional[int], str]:
    """返回 (全 A 总量, 拿不到的原因)。总量 None 时原因必非空 —— 拿不到就说拿不到。

    旧版只返回 None，调用方无从区分「没测过」「文件坏了」「过期不采信」，
    于是展示池注里那段「差 N 只」静默消失，读的人以为全 A 就这么些。
    """
    p = _root() / "data" / "market_total.json"
    if not p.exists():
        return None, "全 A 总量没测过（data/market_total.json 不在）"
    try:
        j = json.loads(p.read_text(encoding="utf-8"))
        total = int(j.get("raw") or 0)
        as_of = str(j.get("asOf") or "")
    except (ValueError, TypeError, OSError):
        return None, "全 A 总量文件读不出来（data/market_total.json）"
    if total <= 0:
        return None, "全 A 总量未知（计数端点没取到，raw=null）⇒ 需重测"
    if as_of:
        try:
            age = (datetime.now() - datetime.fromisoformat(as_of)).days
        except ValueError:
            age = None
        if age is not None and age > MARKET_TOTAL_MAX_AGE_DAYS:
            return None, ("全 A 总量已过期 %d 天（asOf=%s，上限 %d 天）⇒ 不采信，需重测"
                          % (age, as_of, MARKET_TOTAL_MAX_AGE_DAYS))
    return total, ""


def _market_total() -> Optional[int]:
    """全 A 总量（参考值，非池）。由 tools/measure_market_total.py 落盘，过期 7 天不采信。"""
    return _market_total_read()[0]


def _names_of(conn: sqlite3.Connection, codes: Sequence[str]) -> Dict[str, str]:
    """名称兜底：从 signal_quote 取最近一次出现的名字（只为可读，不参与判断）。"""
    if not codes:
        return {}
    out: Dict[str, str] = {}
    marks = ",".join("?" for _ in codes)
    try:
        rows = _rows_as_dict(conn.execute(
            "SELECT code, name FROM signal_quote WHERE code IN (%s) AND name IS NOT NULL "
            "AND name <> '' GROUP BY code" % marks, list(codes)))
        for r in rows:
            out[str(r["code"])] = str(r["name"])
    except sqlite3.Error:
        pass
    return out


# ---------------------------------------------------------------------------
# 落库 / 读取
# ---------------------------------------------------------------------------

def build(conn: sqlite3.Connection, display_size: Optional[int] = None,
          day: Optional[str] = None, write: bool = True) -> Dict[str, object]:
    """重算四个池并（默认）落库。返回 registry 结构。

    display_size：展示池只数。库里推不出来（它来自外部行情源），
      调用方能测到就传（例如 UI 拉完全市场后回填），测不到就留 None —— 
      **不拿历史值冒充今天**，size_known=0 如实标出来。
    """
    ensure_schema(conn)
    if display_size is None:
        display_size, display_err = _display_size_from_stocklist()
    else:
        display_err = ""
    market_total, market_total_why = _market_total_read()
    daily_codes, daily_names, day_used = _codes_daily(conn, day)
    research_codes = _codes_research(conn)
    research_set = set(research_codes)
    auth_codes = [c for c in daily_codes if c in research_set]

    names = dict(_names_of(conn, auth_codes))
    names.update({k: v for k, v in daily_names.items() if v})

    pools: List[Dict[str, object]] = []
    ts = _now()

    def _row(pool_id: str, codes: Optional[Sequence[str]], as_of: Optional[str],
             size_override: Optional[int] = None, note: str = "",
             size_known: bool = True) -> Dict[str, object]:
        meta = POOL_META[pool_id]
        size = len(codes) if codes is not None else size_override
        return {
            "pool_id": pool_id,
            "role": meta["role"],
            "title": meta["title"],
            "source": meta["source"],
            "size": size,
            "size_known": 1 if size_known else 0,
            "as_of": as_of,
            "is_decision_input": int(meta["is_decision_input"]),
            "is_authority": 1 if pool_id == POOL_AUTHORITY else 0,
            "member_hash": _hash(codes) if codes is not None else None,
            "note": note,
            "desc": meta["desc"],
            "consumers": meta["consumers"],
            "updated_at": ts,
        }

    auth_note = ""
    if not daily_codes:
        auth_note = "当日没有日更池（signal_quote 为空），权威池为空"
    else:
        dropped = len(daily_codes) - len(auth_codes)
        auth_note = "日更池 %d 只，其中 %d 只没有复权历史，不进权威池" % (len(daily_codes), dropped)

    pools.append(_row(POOL_AUTHORITY, auth_codes, day_used, note=auth_note))
    pools.append(_row(POOL_DAILY, daily_codes, day_used,
                      note="" if daily_codes else "最近信号日无落库行情"))
    pools.append(_row(POOL_RESEARCH, research_codes, None,
                      note="复权因子覆盖的全部代码（含历史换出的票）"))
    display_note = ("前端静态代码表 ui/src/data/stockList.ts 的条目数（沪主板+深主板+创业板）。"
                    "**不含科创板/北交所，不是全 A**")
    if market_total:
        display_note += ("；全 A 实测约 %d 只，差 %d 只 —— 别拿 %s 当分母算覆盖率"
                         % (market_total, max(0, market_total - (display_size or 0)),
                            display_size or "展示池只数"))
    elif market_total_why:
        display_note += "；" + market_total_why
    if display_err:
        display_note += "；" + display_err
    pools.append(_row(POOL_DISPLAY, None, None, size_override=display_size,
                      note=display_note, size_known=display_size is not None))

    if write:
        with conn:
            conn.execute("DELETE FROM pool_registry")
            conn.execute("DELETE FROM pool_registry_member")
            for p in pools:
                conn.execute(
                    "INSERT INTO pool_registry(pool_id,role,title,source,size,size_known,as_of,"
                    "is_decision_input,is_authority,member_hash,note,updated_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (p["pool_id"], p["role"], p["title"], p["source"], p["size"],
                     p["size_known"], p["as_of"], p["is_decision_input"],
                     p["is_authority"], p["member_hash"], p["note"], p["updated_at"]))
            member_rows: List[Tuple[str, str, str]] = []
            for code in auth_codes:
                member_rows.append((POOL_AUTHORITY, code, names.get(code, "")))
            for code in daily_codes:
                member_rows.append((POOL_DAILY, code, names.get(code, "")))
            for code in research_codes:
                member_rows.append((POOL_RESEARCH, code, names.get(code, "")))
            conn.executemany(
                "INSERT OR IGNORE INTO pool_registry_member(pool_id,code,name) VALUES(?,?,?)",
                member_rows)

    return {
        "version": POOL_REGISTRY_VERSION,
        "generatedAt": ts,
        "signalDay": day_used,
        "pools": pools,
        "summary": {
            "authority": len(auth_codes),
            "daily": len(daily_codes),
            "research": len(research_codes),
            "display": display_size,
            "marketTotal": market_total,
        },
    }


def _rows_as_dict(cur) -> List[Dict[str, object]]:
    """把游标结果转成 dict 列表 —— 不依赖 row_factory（调用方可能持裸 sqlite3 连接）。"""
    cols = [d[0] for d in (cur.description or [])]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


def read(conn: sqlite3.Connection) -> Dict[str, object]:
    """读注册表（不重算）。库里没有就返回空壳。"""
    try:
        cur = conn.execute("SELECT * FROM pool_registry")
        pools = _rows_as_dict(cur)
    except sqlite3.Error:
        return {"version": POOL_REGISTRY_VERSION, "generatedAt": None, "pools": [], "summary": {}}
    order = {pid: i for i, pid in enumerate(POOL_ORDER)}
    pools.sort(key=lambda p: order.get(str(p.get("pool_id")), 99))
    summary = {str(p["pool_id"]): p["size"] for p in pools}
    summary["marketTotal"] = _market_total()
    gen = max((str(p.get("updated_at") or "") for p in pools), default="") or None
    return {
        "version": POOL_REGISTRY_VERSION,
        "generatedAt": gen,
        "signalDay": next((p["as_of"] for p in pools
                           if p["pool_id"] == POOL_AUTHORITY), None),
        "pools": pools,
        "summary": summary,
    }


def authority_codes(conn: sqlite3.Connection) -> List[str]:
    """权威池成员代码（按代码升序）。注册表缺席时返回空列表 —— 调用方必须自己决定降级还是报错。"""
    try:
        rows = conn.execute(
            "SELECT code FROM pool_registry_member WHERE pool_id=? ORDER BY code",
            (POOL_AUTHORITY,)).fetchall()
    except sqlite3.Error:
        return []
    return [str(r[0]) for r in rows]


# ---------------------------------------------------------------------------
# 自洽性核验
# ---------------------------------------------------------------------------

def consistency(conn: sqlite3.Connection) -> List[Dict[str, str]]:
    """核验注册表是否自洽。返回问题清单（空 = 通过）。

    核的都是**能被证伪**的事，不是"看起来对不对"：
      ① 注册表存在且四个池齐全
      ② 权威池唯一（is_authority=1 恰好一行）
      ③ 只有 role ∈ {authority, live} 允许 is_decision_input=1
      ④ size 必须等于成员表实际行数（size_known=1 的池）
      ⑤ member_hash 必须等于成员表重算值（防"表里一套、指纹一套"）
      ⑥ 权威池 ⊆ 日更池，且 ⊆ 研究样本
    """
    problems: List[Dict[str, str]] = []
    try:
        rows = {str(r["pool_id"]): r
                for r in _rows_as_dict(conn.execute("SELECT * FROM pool_registry"))}
    except sqlite3.Error as exc:
        return [{"level": "P1", "code": "no-table", "msg": "pool_registry 表不存在：%s" % exc}]

    if not rows:
        return [{"level": "P1", "code": "empty", "msg": "池注册表是空的（没跑过 build）"}]

    missing = [p for p in POOL_ORDER if p not in rows]
    if missing:
        problems.append({"level": "P1", "code": "missing-pool",
                         "msg": "注册表缺池：%s" % "、".join(missing)})

    auth = [pid for pid, r in rows.items() if int(r.get("is_authority") or 0) == 1]
    if len(auth) != 1:
        problems.append({"level": "P1", "code": "authority-not-unique",
                         "msg": "权威池必须唯一，实测 %d 个（%s）" % (len(auth), "、".join(auth) or "无")})

    for pid, r in rows.items():
        role = str(r.get("role") or "")
        if int(r.get("is_decision_input") or 0) == 1 and role not in ("authority", "live"):
            problems.append({"level": "P1", "code": "display-as-input",
                             "msg": "池 %s（role=%s）被标成决策输入 —— 展示/研究池不许当输入" % (pid, role)})

    def _members(pid: str) -> List[str]:
        try:
            return [str(x[0]) for x in conn.execute(
                "SELECT code FROM pool_registry_member WHERE pool_id=? ORDER BY code", (pid,))]
        except sqlite3.Error:
            return []

    for pid, r in rows.items():
        # display 池的成员不落库（前端静态表逐行实测，落进来只会变成第二份真相），
        # 它的 size 由 stockList.ts 逐行数出来 —— 所以只核「数得到」，不核「成员表对得上」。
        if pid == POOL_DISPLAY:
            if int(r.get("size_known") or 0) == 0 or r.get("size") is None:
                problems.append({"level": "P2", "code": "display-size-unknown",
                                 "msg": "展示池只数没数出来（前端静态表缺失或不可读）"})
            continue
        mem = _members(pid)
        if int(r.get("size_known") or 0) == 1:
            if r.get("size") is None or int(r["size"]) != len(mem):
                problems.append({"level": "P1", "code": "size-mismatch",
                                 "msg": "池 %s 记的 size=%s，成员表实际 %d 只"
                                        % (pid, r.get("size"), len(mem))})
        h = _hash(mem)
        if str(r.get("member_hash") or "") != h:
            problems.append({"level": "P1", "code": "hash-mismatch",
                             "msg": "池 %s 的 member_hash=%s，按成员表重算=%s"
                                    % (pid, r.get("member_hash"), h)})

    auth_set = set(_members(POOL_AUTHORITY))
    for other, label in ((POOL_DAILY, "日更池"), (POOL_RESEARCH, "研究样本")):
        extra = auth_set - set(_members(other))
        if extra:
            problems.append({"level": "P1", "code": "authority-outside-" + other,
                             "msg": "权威池有 %d 只不在%s里：%s"
                                    % (len(extra), label, "、".join(sorted(extra)[:10]))})
    problems.extend(drift_vs_signal_run(conn))
    return problems


def drift_vs_signal_run(conn: sqlite3.Connection) -> List[Dict[str, str]]:
    """口径漂移：注册表是一套，最近一次真正的信号跑是另一套。

    为什么这条重要：注册表本身可以天天重算得很漂亮，但引擎如果用别的池跑过，
    "唯一权威池"就只是一份文件。这条判据把两边对上：最近 signal_run 的
    universe_size 必须等于注册表权威池只数；日期也必须对得上。
    """
    problems: List[Dict[str, str]] = []
    try:
        row = conn.execute(
            "SELECT trade_date, universe_size, note FROM signal_run "
            "ORDER BY trade_date DESC, created_at DESC LIMIT 1").fetchone()
    except sqlite3.Error:
        return problems
    if not row:
        return problems
    day, uni_size, note = row[0], row[1], (row[2] or "")
    # backfill / 离线夹具跑不是当日实盘口径，不参与比对（如实跳过，不假装一致）
    if "backfill" in str(note) or "offline" in str(note):
        return problems
    try:
        auth = conn.execute(
            "SELECT size, as_of FROM pool_registry WHERE pool_id=?", (POOL_AUTHORITY,)).fetchone()
    except sqlite3.Error:
        return problems
    if not auth or auth[0] is None:
        return problems
    if int(auth[0]) != int(uni_size or 0):
        problems.append({"level": "P2", "code": "drift-vs-run",
                         "msg": "口径漂移：最近信号跑（%s）用的是 %s 只，注册表权威池 %s 只"
                                % (day, uni_size, auth[0])})
    elif auth[1] and str(auth[1]) != str(day):
        problems.append({"level": "P2", "code": "stale-authority",
                         "msg": "权威池的 as_of=%s，最近信号跑是 %s —— 注册表没跟上" % (auth[1], day)})
    return problems


def _norm_date(v) -> Optional[str]:
    """把库里五花八门的日期写法折成 YYYY-MM-DD；认不出返回 None。

    trade_calendar.cal_date 历史上混过 20260101 / 2026-01-01 / 2026/01/01 三种，
    这里只做"读侧看范围"用，不回写库。
    """
    if v is None:
        return None
    s = str(v).strip()
    if not s:
        return None
    s = s[:10].replace("/", "-")
    if len(s) == 8 and s.isdigit():
        return "%s-%s-%s" % (s[:4], s[4:6], s[6:])
    return s if len(s) == 10 and s[4] == "-" else None


def calendar_block(conn: sqlite3.Connection, today: Optional[str] = None) -> Dict[str, object]:
    """交易日历覆盖体检（巡检 #21）。

    日历只到 2026-12-31 的话，2027 年任何「下一个交易日」「区间右端」的推算
    都会**静默截断**——不报错，只是把所有未来日期算成最后一天。
    这里把"还剩多少天 / 剩多少交易日"摊开，让截断变成看得见的数字。
    """
    import datetime as _dt
    try:
        rows = conn.execute("SELECT cal_date, is_open FROM trade_calendar").fetchall()
    except sqlite3.Error as exc:
        return {"ok": False, "level": "P1", "note": "trade_calendar 读不了：%s" % exc}
    if not rows:
        return {"ok": False, "level": "P1", "note": "trade_calendar 是空的"}

    days = []
    opens = []
    for r in rows:
        d = _norm_date(r[0] if not hasattr(r, "keys") else r["cal_date"])
        if not d:
            continue
        days.append(d)
        try:
            is_open = int(r[1] if not hasattr(r, "keys") else r["is_open"] or 0)
        except (TypeError, ValueError):
            is_open = 0
        if is_open:
            opens.append(d)
    if not days:
        return {"ok": False, "level": "P1", "note": "trade_calendar 里没有一行能认出的日期"}

    start, end = min(days), max(days)
    if today is None:
        today = _dt.date.today().isoformat()
    try:
        left = (_dt.date.fromisoformat(end) - _dt.date.fromisoformat(today)).days
    except ValueError:
        left = None
    open_left = len([d for d in opens if d > today]) if left is not None else None

    if left is None:
        level = "P2"
        note = "算不出剩余天数（今天 %s 不合法）" % today
    elif left < 0:
        level = "P1"
        note = "日历已经过期 %d 天（末日 %s）—— 所有「下一个交易日」都在截断" % (-left, end)
    elif open_left is not None and open_left < 20:
        level = "P1"
        note = "只剩 %d 个交易日到 %s，年前必须补下一年" % (open_left, end)
    elif left < 120:
        level = "P2"
        note = "只剩 %d 天（%s 个交易日）到 %s，该补下一年了" % (left, open_left, end)
    else:
        level = "OK"
        note = "覆盖到 %s，还剩 %d 天（%s 个交易日）" % (end, left, open_left)

    return {"start": start, "end": end, "days": len(days), "openDays": len(opens),
            "today": today, "daysLeft": left, "openDaysLeft": open_left,
            "ok": level == "OK", "level": level, "note": note,
            "source": "内置节假日规则（国务院安排公布后需重生成）"}


def to_json(conn: sqlite3.Connection, path: Optional[str] = None) -> Dict[str, object]:
    """导出 data/pool_registry.json（审计与前端读这个，不直连库）。"""
    reg = read(conn)
    reg["consistency"] = consistency(conn)
    reg["signal"] = _signal_block(conn)
    reg["calendar"] = calendar_block(conn)
    if path:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(reg, ensure_ascii=False, indent=2), encoding="utf-8")
    return reg


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _print_human(reg: Dict[str, object]) -> None:
    print("池注册表 %s（信号日 %s）" % (reg.get("version"), reg.get("signalDay") or "-"))
    print("-" * 78)
    for p in reg.get("pools") or []:
        size = p.get("size")
        shown = ("%d 只" % size) if size is not None else "未知（外部源未测）"
        flag = "【权威】" if int(p.get("is_authority") or 0) else ""
        inp = "决策输入" if int(p.get("is_decision_input") or 0) else "非决策输入"
        print("%-10s %-6s %-8s %-8s %s" % (p.get("pool_id"), flag, shown, inp, p.get("title")))
        if p.get("note"):
            print("           %s" % p["note"])
    problems = reg.get("consistency") or []
    print("-" * 78)
    if problems:
        print("自洽性：%d 处问题" % len(problems))
        for x in problems:
            print("  [%s] %s" % (x["level"], x["msg"]))
    else:
        print("自洽性：通过")
    cal = reg.get("calendar")
    if cal:
        print("-" * 78)
        print("交易日历：%s ~ %s（%s 天 / %s 个交易日）" % (
            cal.get("start") or "-", cal.get("end") or "-", cal.get("days"), cal.get("openDays")))
        print("  [%s] %s" % (cal.get("level"), cal.get("note")))


def main(argv: Optional[Sequence[str]] = None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="池注册表（唯一权威池）")
    ap.add_argument("--build", action="store_true", help="重算并落库")
    ap.add_argument("--check", action="store_true", help="自洽性核验（不一致 exit 1）")
    ap.add_argument("--json", dest="json_path", default="data/pool_registry.json",
                    help="导出 JSON（默认 data/pool_registry.json；传空串则不导出）")
    ap.add_argument("--print", dest="do_print", action="store_true", help="打印人读版")
    ap.add_argument("--display-size", type=int, default=None, help="展示池只数（外部源实测才传）")
    ap.add_argument("--day", default=None, help="指定信号日（默认最近）")
    ap.add_argument("--db", default=None, help="库路径（默认 data/quant_data.db）")
    args = ap.parse_args(list(argv) if argv is not None else None)

    conn = _connect(args.db)
    try:
        if args.build or not args.check:
            build(conn, display_size=args.display_size, day=args.day, write=True)
        reg = to_json(conn, args.json_path or None) if not args.check else read(conn)
        problems = reg.get("consistency")
        if problems is None:
            problems = consistency(conn)
        if args.do_print or not args.check:
            _print_human(reg)
        if args.check:
            if problems:
                for x in problems:
                    print("[%s] %s" % (x["level"], x["msg"]))
                return 1
            print("池注册表自洽：通过")
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
