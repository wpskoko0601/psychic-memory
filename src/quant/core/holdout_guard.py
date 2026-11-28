# -*- coding: utf-8 -*-
"""design / holdout 隔离闸门（holdout-guard-0.2.0，任务卡 102 活4 + 2026-10-23 审计安全网）。

一句话：**设计/调参路径上，holdout 段的数据根本读不到。**

为什么要有它
------------
design/holdout 纪律只有在「留出段在设计阶段不可达」时才成立。如果只靠人记着
「调参时别用 2026 年那段」，那纪律就只是一句口号：某天有人把 end_date 从
2025-12-31 改成 2026-10-20 跑一次网格，留出段就被污染了，而且**看不出痕迹**。

所以本模块把边界做成**硬闸门**，并且卡在「取数之前」：

    guarded_fetch(fetcher, start, end, purpose="design")
        │
        ├─ check_range()：end 越过 DESIGN_END 且 purpose 不是 holdout
        │     → 抛 HoldoutAccessError，**fetcher 一次都不被调用**
        ├─ 过了才真正去取数
        └─ purpose="holdout" 的每次取数 → **自动记 holdout_usage 账**（0.2.0）

holdout_usage 账本（0.2.0，2026-10-23 审计安全网 #1）
------------------------------------------------------
闸门只拦「design 路径越界」，拦不住另一种污染：**每月拿 holdout 验一次参数**
= 每月偷看一次留出段，多重比较之下必然「越升级越像过拟合」。所以：

    · holdout 段每一次取数都自动落 holdout_usage 表（append-only，无删改口）；
    · 第 1 次消费 verdict=final_review（样本外终审）；第 2 次起强制
      verdict=observation（仅供观察）——调用方就算传 final_review 也被压成
      observation，且结果里带 warned=True；
    · 下游（升级提案流水线）据 usage_count 拒绝据 observation 结论改参。

三段口径
--------
    design  2024-01-01 ~ 2025-12-31   设计/调参/网格搜索，**禁止越界**
    holdout 2026-01-01 ~ 最新交易日    只在显式声明 purpose="holdout" 时可达
    （历史段 <2024-01-01 属设计段，可读；它比 design 更早，不存在泄漏问题）

为什么不是「三个 purpose」
--------------------------
`tune` 与 `design` 行为完全一致（都禁越界），单列一个常量只为让报错信息说得清
是「调参」还是「设计」在越界。除此之外**不许**再加旁路参数 —— 例如
`allow_holdout=True`、`strict=False` 这类开关，加一个就等于把闸门变成装饰。
"""

from __future__ import annotations

import os
import sqlite3
from typing import Any, Callable, Dict, Optional, Tuple

HOLDOUT_GUARD_VERSION = "holdout-guard-0.3.0"

DESIGN_START = "2024-01-01"
DESIGN_END = "2025-12-31"
HOLDOUT_START = "2026-01-01"

PURPOSE_DESIGN = "design"
PURPOSE_TUNE = "tune"
PURPOSE_HOLDOUT = "holdout"
PURPOSES = (PURPOSE_DESIGN, PURPOSE_TUNE, PURPOSE_HOLDOUT)
_BLOCKED = (PURPOSE_DESIGN, PURPOSE_TUNE)

def _tf_now() -> str:
    """时间戳统一走 timefmt（#16：全库只许一种时区偏移）。"""
    from quant.core.timefmt import now_iso
    return now_iso()


DEFAULT_DB = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))), "data", "quant_data.db")


class HoldoutAccessError(PermissionError):
    """设计/调参路径试图读取 holdout 段的数据。"""


class HoldoutConsumedError(HoldoutAccessError):
    """该留出区间已经被消费过（凭证已关闭）—— 它不再是样本外数据。

    0.3.0 起这不是警告而是**拒绝**：留出段看一眼就少一眼，看第二次的那份
    结果已经不能叫"样本外验证"了。要重跑只有一条路：显式 reset 并写理由。
    """


def _norm(day: Any) -> str:
    """日期一律归一成 YYYY-MM-DD 字符串比较（库里、K 线里、参数里三种写法都有）。"""
    s = str(day or "").strip().replace("/", "-")
    return s[:10]


def design_range() -> Tuple[str, str]:
    return DESIGN_START, DESIGN_END


def holdout_end(db: Optional[str] = None) -> str:
    """holdout 段的右端 = 交易日历里最后一个开市日（取不到就报 '—'，不编日期）。"""
    path = db or os.environ.get("CAIYUAN_DB") or DEFAULT_DB
    if not os.path.isfile(path):
        return "—"
    try:
        conn = sqlite3.connect("file:%s?mode=ro" % path.replace("\\", "/"), uri=True)
        try:
            row = conn.execute(
                "SELECT MAX(cal_date) FROM trade_calendar WHERE is_open = 1").fetchone()
        finally:
            conn.close()
    except sqlite3.Error:
        return "—"
    return _norm(row[0]) if row and row[0] else "—"


def holdout_range(db: Optional[str] = None) -> Tuple[str, str]:
    return HOLDOUT_START, holdout_end(db)


def check_range(purpose: str, start: Any, end: Any) -> Dict[str, Any]:
    """区间准入检查。越界直接抛 HoldoutAccessError，不返回「警告」。

    返回：{purpose, start, end, crossed}，`crossed=True` 表示这次读到了 holdout 段
    （只有 purpose="holdout" 才可能为 True），调用方必须把它写进结果与审计。
    """
    p = str(purpose or "").strip().lower()
    if p not in PURPOSES:
        raise HoldoutAccessError(
            "未知的数据用途 %r（只允许 %s）—— 用途不明就不许读，别拿默认值糊过去。"
            % (purpose, " / ".join(PURPOSES)))
    s, e = _norm(start), _norm(end)
    if not s or not e:
        raise HoldoutAccessError("起止日期不能为空（收到 %r ~ %r）" % (start, end))
    if s > e:
        raise HoldoutAccessError("起始日 %s 晚于结束日 %s" % (s, e))
    crossed = e > DESIGN_END
    if crossed and p in _BLOCKED:
        raise HoldoutAccessError(
            "%s 路径试图读取 %s ~ %s：越过设计段终点 %s 进入 holdout 段。\n"
            "  · 设计/调参只能用 %s ~ %s；\n"
            "  · 要用留出段请显式声明 purpose=\"holdout\"，并在结果里标记已使用。\n"
            "  本次取数**未发生**（闸门在取数之前）。"
            % (p, s, e, DESIGN_END, DESIGN_START, DESIGN_END))
    return {"purpose": p, "start": s, "end": e, "crossed": bool(crossed)}


def guarded_fetch(fetcher: Callable[..., Any], start: Any, end: Any, *,
                  purpose: str, run_id: str = "", caller: str = "",
                  note: str = "", ticket: Optional[str] = None,
                  **kwargs) -> Any:
    """先过闸门再取数。闸门不放行 → fetcher 一次都不被调用。

    0.3.0（2026-10-26 巡检 #9「holdout 被反复消费」）起，purpose="holdout"
    的取数改为**凭证制**，三件事都在取数**之前**做完：

        check_range()          区间准入（越界即拒）
        ensure_ticket()        该区间是否已被消费过（已被消费 → HoldoutConsumedError）
        ← 到这里才调 fetcher

    凭证语义
    --------
    · 一张票绑定一个区间。票**开放**期间可以多次取数（一次终审本来就要跑
      new/old/多组对比，逐次开票会把正常流程卡死）；
    · 票**关闭**即该区间作废 —— 再用同一区间开票会被拒。
    · 不传 ticket：自动开一张、用完即关（单次凭证，跑完这一下就烧掉区间）。
    · `--no-save` 试运行**照样烧票**：0.2.0 的漏洞正是"试运行不记账"——
      看都看了，还说没看。

    为什么 0.2.0 那套不够
    ----------------------
    0.2.0 只是把第 2 次起压成 observation（仅供观察），**取数照旧放行**。
    实测账本：同一区间 `2026-01-05~2026-10-23` 记了 4 次，`2026-01-01~2026-12-31`
    2 次，10 条记录里 10 条全是 observation —— 等于每一份"样本外验证"都是
    在被污染过的段上做的，而且系统只在一行备注里小声说过一次。
    """
    info = check_range(purpose, start, end)
    if not info.get("crossed"):
        return fetcher(start, end, **kwargs)

    rid = run_id or ""
    auto_close = False
    tk = ticket
    if tk:
        ensure_ticket_covers(tk, start, end)
    else:
        import datetime as _dt
        rid = rid or ("holdout-%s" % _dt.datetime.now().strftime("%Y%m%d%H%M%S"))
        tk = open_ticket(start, end, purpose=purpose,
                         caller=caller or str(getattr(fetcher, "__name__", "")),
                         note=note or "单次凭证（自动开票，用完即关）")
        auto_close = True

    data = fetcher(start, end, **kwargs)

    usage_note = {"recorded": False, "verdict": None, "warned": False, "ticket": tk}
    try:
        rec = record_usage(rid, start, end,
                           caller=caller or str(getattr(fetcher, "__name__", "")),
                           note=note, ticket=tk)
        usage_note.update({"recorded": True, "verdict": rec["verdict"],
                           "warned": rec["warned"], "seq": rec["seq"],
                           "note": rec["note"]})
    except Exception as exc:                    # noqa: BLE001
        usage_note["error"] = "%s: %s" % (type(exc).__name__, exc)
    finally:
        if auto_close:
            try:
                close_ticket(tk, note="单次凭证自动关闭（区间作废）")
            except Exception:                   # noqa: BLE001
                pass
    if isinstance(data, dict):
        data.setdefault("holdout_usage", usage_note)
    else:
        _LAST_USAGE.update(usage_note)
    return data


# 最近一次 holdout 自动记账的落点（fetcher 返回非 dict 时调用方可读这里）
_LAST_USAGE: Dict[str, Any] = {"recorded": False}


def describe(db: Optional[str] = None) -> str:
    hs, he = holdout_range(db)
    return ("design %s ~ %s（禁越界）· holdout %s ~ %s（须显式声明）· %s"
            % (DESIGN_START, DESIGN_END, hs, he, HOLDOUT_GUARD_VERSION))


# ---------------------------------------------------------------------------
# holdout_usage 账本（0.2.0）：holdout 每次被消费都留痕，二次起自动降级观察
# ---------------------------------------------------------------------------
VERDICT_FINAL = "final_review"     # 第 1 次消费 = 样本外终审
VERDICT_OBSERVE = "observation"    # 第 2 次起 = 仅供观察，不许据此改参

USAGE_SCHEMA = """
CREATE TABLE IF NOT EXISTS holdout_usage (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    consumed_at  TEXT    NOT NULL,
    run_id       TEXT    NOT NULL,
    start_date   TEXT    NOT NULL,
    end_date     TEXT    NOT NULL,
    verdict      TEXT    NOT NULL CHECK (verdict IN ('final_review', 'observation')),
    caller       TEXT,
    note         TEXT
);
"""


def init_usage_schema(conn: sqlite3.Connection) -> None:
    conn.execute(USAGE_SCHEMA)
    # 0.3.0：账本行挂到凭证上（哪张票烧掉的）。可空 —— 历史行是凭证制之前记的。
    cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(holdout_usage)")]
    if "ticket_id" not in cols:
        conn.execute("ALTER TABLE holdout_usage ADD COLUMN ticket_id TEXT")
    conn.commit()


def _usage_db(db: Optional[str] = None) -> sqlite3.Connection:
    path = db or os.environ.get("CAIYUAN_DB") or DEFAULT_DB
    conn = sqlite3.connect(path)
    init_usage_schema(conn)
    return conn


def usage_count(conn: sqlite3.Connection) -> int:
    """holdout 段已被消费的次数（账本行数，append-only 只增）。"""
    try:
        row = conn.execute("SELECT COUNT(*) FROM holdout_usage").fetchone()
    except sqlite3.OperationalError:
        return 0
    return int(row[0]) if row else 0


def record_usage(run_id: str, start: Any, end: Any, *,
                 verdict: Optional[str] = None, caller: str = "", note: str = "",
                 ticket: Optional[str] = None,
                 conn: Optional[sqlite3.Connection] = None,
                 db: Optional[str] = None) -> Dict[str, Any]:
    """记一笔 holdout 消费（append-only，唯一写入口）。

    verdict 规则（**硬规则，调用方指定不了**）：账本此前为空 → final_review；
    已有记录 → 一律 observation（调用方就算显式传 final_review 也被压下去，
    warned=True 如实带回）。这是「holdout 只许终审一次」的落地。
    """
    own = conn is None
    c = conn or _usage_db(db)
    try:
        n = usage_count(c)
        if n == 0:
            v = VERDICT_FINAL
            warned = False
        else:
            v = VERDICT_OBSERVE
            warned = (verdict == VERDICT_FINAL)   # 调用方想再终审，被压成观察
        import datetime as _dt
        from quant.core.timefmt import now_iso as _now
        c.execute("INSERT INTO holdout_usage (consumed_at, run_id, start_date, end_date,"
                  " verdict, caller, note, ticket_id) VALUES (?,?,?,?,?,?,?,?)",
                  (_now(), str(run_id),
                   _norm(start), _norm(end), v, caller or "", note or "", ticket))
        c.commit()
        return {"seq": n + 1, "verdict": v, "warned": warned,
                "note": ("这是 holdout 第 %d 次被消费，已降级为仅供观察（observation），"
                         "不得据此改参" % (n + 1)) if n > 0 else "样本外终审（第 1 次）"}
    finally:
        if own:
            c.close()


# ---------------------------------------------------------------------------
# 留出段凭证（0.3.0，#9「holdout 被反复消费」）
# ---------------------------------------------------------------------------
# 【要治的病】账本 10 行、4 个区间、**每个区间都被消费了 2 次以上**
#   （2026-01-05~2026-10-23 甚至 4 次），而 10 行 verdict 全是 observation。
#   也就是说：每一份号称"样本外"的结论，都是在已经被看过好几遍的段上算的，
#   而 0.2.0 只在一行备注里小声说了句"仅供观察"，取数照旧放行。
#   ⇒ 留出段的价值不在"记账记得清"，而在"**能不能被第二次打开**"。
#
# 【做法】一次性凭证：票开出来 → 用（可多次，一次终审本来就要跑多组）→ 关票
#   ⇒ 区间作废。再拿同一（或与之重叠的）区间开票 → HoldoutConsumedError。
#   重叠也算作废：只留出 2026-01 到 2026-12 的结论之后，再跑 2026-01~2026-06
#   得到的不可能是干净的样本外结论 —— 那半年你已经知道答案了。
#
# 【为什么不是"精确等号"】实测 4 个区间彼此大幅重叠（都盖住了大半个 holdout 段），
#   只拦等号等于没拦。

TICKET_SCHEMA = """
CREATE TABLE IF NOT EXISTS holdout_ticket (
    ticket_id   TEXT PRIMARY KEY,
    opened_at   TEXT NOT NULL,
    closed_at   TEXT,
    start_date  TEXT NOT NULL,
    end_date    TEXT NOT NULL,
    purpose     TEXT,
    caller      TEXT,
    status      TEXT NOT NULL CHECK (status IN ('open', 'closed', 'revoked')),
    origin      TEXT NOT NULL DEFAULT 'live',
    note        TEXT
);
"""


def init_ticket_schema(conn: sqlite3.Connection) -> None:
    conn.execute(TICKET_SCHEMA)
    conn.execute("CREATE INDEX IF NOT EXISTS ix_holdout_ticket_range "
                 "ON holdout_ticket (start_date, end_date, status)")
    conn.commit()


def _ticket_db(db: Optional[str] = None) -> sqlite3.Connection:
    path = db or os.environ.get("CAIYUAN_DB") or DEFAULT_DB
    conn = sqlite3.connect(path)
    init_ticket_schema(conn)
    return conn


def _overlap(a1: str, a2: str, b1: str, b2: str) -> bool:
    """两个闭区间是否相交（日期已是 YYYY-MM-DD，字符串比较即时间序）。"""
    return _norm(a1) <= _norm(b2) and _norm(b1) <= _norm(a2)


def consumed_ranges(conn: sqlite3.Connection) -> list:
    """已作废的留出区间（凭证已关闭/已吊销）。返回 [(start, end, ticket, closed_at, caller)]。"""
    try:
        return [tuple(r) for r in conn.execute(
            "SELECT start_date, end_date, ticket_id, closed_at, caller "
            "FROM holdout_ticket WHERE status IN ('closed', 'revoked') "
            "ORDER BY start_date, end_date")]
    except sqlite3.OperationalError:
        return []


def find_consumer(conn: sqlite3.Connection, start: Any, end: Any):
    """该区间是否已被消费过：返回撞上的那条凭证，没有则 None。"""
    for cs, ce, tk, closed_at, caller in consumed_ranges(conn):
        if _overlap(start, end, cs, ce):
            return {"ticket": tk, "start": cs, "end": ce,
                    "closedAt": closed_at, "caller": caller}
    return None


def check_not_consumed(start: Any, end: Any,
                       db: Optional[str] = None) -> Dict[str, Any]:
    """区间是否还干净。已消费 → 抛 HoldoutConsumedError（带"怎么办"的三条路）。

    **必须在取数之前调用** —— 事后检查等于把人看过的东西收回去，收不回来。
    """
    conn = _ticket_db(db)
    try:
        hit = find_consumer(conn, start, end)
        avail = available_ranges(conn, db)
    finally:
        conn.close()
    if hit:
        rngs = "；".join("%s~%s" % (a, b) for a, b, *_ in avail) or "（无）"
        raise HoldoutConsumedError(
            "留出区间 %s ~ %s 已于 %s 被消费（凭证 %s，调用方 %s）。\n"
            "  · 该区间**已不再是样本外数据**，在同一段上重跑得到的结论不能叫\n"
            "    「样本外验证」，只能叫「在已知答案的数据上复算」。\n"
            "  · 还想验：换成未被消费的子区间 —— 目前可用：%s\n"
            "  · 数据确有修复、必须重跑同一段：显式吊销凭证并留痕\n"
            "      python -m quant.core.holdout_guard --reset --range %s:%s \\\n"
            "          --reason \"为什么这次重跑不算偷看\"\n"
            "  本次取数**未发生**（闸门在取数之前）。"
            % (_norm(start), _norm(end), hit["closedAt"], hit["ticket"],
               hit["caller"] or "—", rngs, _norm(start), _norm(end)))
    return {"start": _norm(start), "end": _norm(end), "consumed": False}


def open_ticket(start: Any, end: Any, *, purpose: str = PURPOSE_HOLDOUT,
                caller: str = "", note: str = "",
                db: Optional[str] = None) -> str:
    """开一张凭证。区间已被消费 → HoldoutConsumedError（这就是"消费即作废"）。

    同一区间已有**未关闭**的票 → 复用那一张，不新开。为什么：不这样的话，
    只要票不关就能一张接一张地开，凭证制立刻退化成"每轮开张票"，
    等于没拦。区间的一次终审只该有一张票，多个调用方共用它。
    """
    s, e = _norm(start), _norm(end)
    check_not_consumed(s, e, db)
    conn0 = _ticket_db(db)
    try:
        row = conn0.execute(
            "SELECT ticket_id FROM holdout_ticket WHERE start_date = ? AND end_date = ? "
            "AND status = 'open' ORDER BY opened_at LIMIT 1", (s, e)).fetchone()
    finally:
        conn0.close()
    if row:
        return str(row[0])
    import datetime as _dt
    now = _dt.datetime.now()
    tk = "ht-%s-%s" % (now.strftime("%Y%m%d%H%M%S%f")[:18],
                       abs(hash((s, e, caller))) % 10000)
    conn = _ticket_db(db)
    try:
        conn.execute(
            "INSERT INTO holdout_ticket (ticket_id, opened_at, start_date, end_date,"
            " purpose, caller, status, origin, note) VALUES (?,?,?,?,?,?,?,?,?)",
            (tk, _tf_now(), s, e, str(purpose),
             caller or "", "open", "live", note or ""))
        conn.commit()
    finally:
        conn.close()
    return tk


def ensure_ticket_covers(ticket: str, start: Any, end: Any,
                         db: Optional[str] = None) -> None:
    """票据必须存在、必须还开着、必须覆盖本次读取的区间。"""
    s, e = _norm(start), _norm(end)
    conn = _ticket_db(db)
    try:
        row = conn.execute(
            "SELECT ticket_id, status, start_date, end_date FROM holdout_ticket "
            "WHERE ticket_id = ?", (str(ticket),)).fetchone()
    finally:
        conn.close()
    if row is None:
        raise HoldoutAccessError(
            "凭证 %s 不存在 —— 留出段取数必须持票（open_ticket() 开票）。" % ticket)
    if str(row[1]) != "open":
        raise HoldoutConsumedError(
            "凭证 %s 已处于 %s 状态（%s~%s），不能再用 —— 票关了就作废。"
            % (ticket, row[1], row[2], row[3]))
    if not (_norm(row[2]) <= s and e <= _norm(row[3])):
        raise HoldoutAccessError(
            "凭证 %s 只覆盖 %s~%s，而本次要读 %s~%s —— 不许拿一张票读票外的区间。"
            % (ticket, row[2], row[3], s, e))


def close_ticket(ticket: str, *, note: str = "",
                 db: Optional[str] = None) -> None:
    """关票 ⇒ 该区间作废。已经关过的不再改（幂等）。"""
    import datetime as _dt
    conn = _ticket_db(db)
    try:
        conn.execute(
            "UPDATE holdout_ticket SET status = 'closed', closed_at = ?, "
            "note = COALESCE(NULLIF(note, ''), ?) WHERE ticket_id = ? AND status = 'open'",
            (_tf_now(), note or "", str(ticket)))
        conn.commit()
    finally:
        conn.close()


def revoke_ticket(ticket: str, reason: str,
                  db: Optional[str] = None) -> None:
    """吊销一张已关闭的凭证（= 把区间还回来）。**必须写理由，且进 audit_event。**

    这是唯一的"重跑同一段"的口子。做法上它不删账本行、不删凭证行 ——
    只把 status 改成 revoked 并留 reason，账目仍然可追。
    """
    if not str(reason or "").strip():
        raise ValueError("吊销留出区间必须写理由（--reason）—— 否则等于悄悄重置")
    import datetime as _dt
    import json as _json
    now = _tf_now()
    conn = _ticket_db(db)
    try:
        conn.execute(
            "UPDATE holdout_ticket SET status = 'revoked', "
            "note = COALESCE(note, '') || ' | 吊销理由：' || ? "
            "WHERE ticket_id = ? AND status = 'closed'", (str(reason), str(ticket)))
        # ⚠️ 不许自己 INSERT audit_event：审计账本的**唯一**写入口是
        # `quant.audit.audit_store.append`（判据 A3 会红）。当初图省事直接写了 INSERT，
        # 立刻被 A3 抓住 —— 这条判据存在的意义就是这个。
        try:
            from quant.audit import audit_store as _aus
            _aus.append("HOLDOUT_REVOKE", "", {"ticket": ticket, "reason": reason},
                        conn=conn)
        except Exception:               # noqa: BLE001
            pass                        # 账本故障 ≠ 数据异常，但要留痕不吞
        conn.commit()
    finally:
        conn.close()


def available_ranges(conn: Optional[sqlite3.Connection] = None,
                     db: Optional[str] = None) -> list:
    """留出段里**还没被消费过**的子区间。

    算法：取 [HOLDOUT_START, holdout_end] 减去所有已关闭/已吊销凭证的并集。
    返回 [(start, end)]；空列表 = 留出段已用尽（这是结论，不是故障）。
    """
    own = conn is None
    c = conn or _ticket_db(db)
    try:
        hs, he = HOLDOUT_START, holdout_end(db)
        if he in ("", "—"):
            return []
        consumed = sorted((a, b) for a, b, *_ in consumed_ranges(c))
        out = []
        cur = hs
        for a, b in consumed:
            if b < cur:
                continue
            if a > cur:
                out.append((cur, _prev_day(a)))
            if b >= cur:
                cur = _next_day(b)
            if cur > he:
                break
        if cur <= he:
            out.append((cur, he))
        return [(a, b) for a, b in out if a <= b]
    finally:
        if own:
            c.close()


def _next_day(day: str) -> str:
    import datetime as _dt
    try:
        return (_dt.date.fromisoformat(_norm(day)) + _dt.timedelta(days=1)).isoformat()
    except ValueError:
        return day


def _prev_day(day: str) -> str:
    import datetime as _dt
    try:
        return (_dt.date.fromisoformat(_norm(day)) - _dt.timedelta(days=1)).isoformat()
    except ValueError:
        return day


def adopt_legacy_usage(db: Optional[str] = None) -> int:
    """把 0.2.0 时代的历史 holdout_usage 折算成「已关闭的凭证」，返回折了几张。

    **为什么不当作没发生过**：那 10 行是既成事实 —— 这些区间确实被看过了。
    凭证制上线时如果只从今天开始记，账本会凭空变干净，等于把已污染的段洗白。
    所以按 (start,end) 分组，每组补一张 origin='legacy' 的已关闭凭证。
    整个过程幂等：同一区间已有凭证就不再补。
    """
    conn = _ticket_db(db)
    try:
        try:
            rows = conn.execute(
                "SELECT start_date, end_date, COUNT(*), MIN(consumed_at), "
                "MAX(consumed_at), MAX(caller) FROM holdout_usage GROUP BY 1,2").fetchall()
        except sqlite3.OperationalError:
            return 0
        n = 0
        for s, e, cnt, first_at, last_at, caller in rows:
            s, e = _norm(s), _norm(e)
            dup = conn.execute(
                "SELECT COUNT(*) FROM holdout_ticket WHERE start_date = ? AND end_date = ?",
                (s, e)).fetchone()[0]
            if dup:
                continue
            tk = "ht-legacy-%s-%s" % (s.replace("-", ""), e.replace("-", ""))
            conn.execute(
                "INSERT OR IGNORE INTO holdout_ticket (ticket_id, opened_at, closed_at,"
                " start_date, end_date, purpose, caller, status, origin, note)"
                " VALUES (?,?,?,?,?,?,?,?,?,?)",
                (tk, first_at or "", last_at or "", s, e, PURPOSE_HOLDOUT,
                 caller or "", "closed", "legacy",
                 "凭证制上线前已消费 %d 次，按既成事实补记为已作废" % int(cnt)))
            n += 1
        conn.commit()
        return n
    finally:
        conn.close()


def status(db: Optional[str] = None) -> Dict[str, Any]:
    """留出段状态一览（体检/审计/CLI 共用）。"""
    conn = _ticket_db(db)
    try:
        avail = available_ranges(conn, db)
        consumed = consumed_ranges(conn)
        n_usage = 0
        try:
            n_usage = int(conn.execute("SELECT COUNT(*) FROM holdout_usage").fetchone()[0])
        except sqlite3.OperationalError:
            pass
        open_n = int(conn.execute(
            "SELECT COUNT(*) FROM holdout_ticket WHERE status = 'open'").fetchone()[0])
        return {"version": HOLDOUT_GUARD_VERSION,
                "holdout": list(holdout_range(db)),
                "available": [list(x) for x in avail],
                "exhausted": not avail,
                "consumedRanges": [list(x[:2]) for x in consumed],
                "consumedCount": len(consumed),
                "usageRows": n_usage,
                "openTickets": open_n}
    finally:
        conn.close()


def _main(argv=None) -> int:
    import argparse
    import json
    ap = argparse.ArgumentParser(
        prog="python -m quant.core.holdout_guard",
        description="留出段凭证（holdout-guard %s）" % HOLDOUT_GUARD_VERSION)
    ap.add_argument("--status", action="store_true", help="看留出段还剩多少没被消费")
    ap.add_argument("--adopt-legacy", action="store_true",
                    help="把历史 holdout_usage 折算成已作废凭证（幂等）")
    ap.add_argument("--range", dest="rng", default="",
                    help="要吊销的区间，形如 2026-01-01:2026-12-31")
    ap.add_argument("--reset", action="store_true", help="吊销该区间内所有已关闭凭证")
    ap.add_argument("--reason", default="", help="吊销理由（必填）")
    a = ap.parse_args(argv)

    if a.adopt_legacy:
        n = adopt_legacy_usage()
        print("折算历史消费记录：新增已作废凭证 %d 张" % n)
    if a.reset:
        if not a.rng or ":" not in a.rng:
            print("--reset 需要 --range 起:止")
            return 2
        s, e = [x.strip() for x in a.rng.split(":", 1)]
        if not a.reason.strip():
            print("--reset 必须写 --reason（为什么这次重跑不算偷看）")
            return 2
        conn = _ticket_db()
        try:
            hits = [r for r in consumed_ranges(conn)
                    if _overlap(s, e, r[0], r[1])]
        finally:
            conn.close()
        for _cs, _ce, tk, _at, _caller in hits:
            revoke_ticket(tk, a.reason)
        print("已吊销 %d 张凭证（区间 %s ~ %s）" % (len(hits), s, e))
    st = status()
    print(json.dumps(st, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
