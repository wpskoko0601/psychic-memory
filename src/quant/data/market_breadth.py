# -*- coding: utf-8 -*-
"""全市场宽度快照（2026-11-09 任务 #51）。

【为什么有这个模块】2026-11-06 落地的「冰点期停荐」阈值 30% 出自**全市场**
档位链（前端 regimeOfUpRatio / sentimentOf 都用全市场上涨占比），引擎却拿
`authority` 池内 277 只算占比 —— 口径与阈值错配。

回算 17 个配对交易日：池内占比与全市场占比的差在 -30.8 ~ +31.8pp 之间跳动，
全市场冰点日对应池内 17.8%~47.3% ⇒ **标定不出等效阈值**（ISSUES #63）。
甲方 11-06 追问「用哪个合理」后定：**停荐统一用全市场上涨占比，阈值仍 30%**。

【数据从哪来】不新开数据源、不新建表：`signal_quote` 自 11-03 起每天只落
authority 池（只数实测见 pool_registry，不在此写死），拿不到全市场；但名称表刷新用的
`sina:Market_Center.getHQNodeData(sh_a,sz_a,hs_bjs)` 本来就是**全市场分页**，
每行自带 `changepercent`。本模块直接复用 `stock_name_table` 的 URL / 节点 /
页长 / 超时实现，只多读一个字段 ⇒ 不重复建链、不与另一会话的行情回补抢表。

【口径与红线】
  · up_ratio = changepercent > 0 的只数 / 全市场去重只数 × 100；
    停牌/无报价票（0）算 flat，进分母 —— 与前端 upRatioOf 的 pct>0 同义。
  · **盘中数据不许当收盘事实**：只有 CST 15:05 之后、且 as_of=今天，
    才允许写 complete=true。盘中调用直接拒绝落盘（宁可回退并标注，不编数）。
  · 全市场只数 < MIN_UNIVERSE(5000) 判为源截断，拒绝落盘（与名称表同下限）。
  · 原子写 .tmp + os.replace + 读回比对，照 `stock_name_table.write_payload` 纪律。
  · 快照只服务**当日决策**；历史日期不抓实时快照（拿不到，也不许倒推）。

【消费方】`decision_filter.decide_freeze(rows, snapshot, reason)` —— 有合格快照
用全市场数，没有则**显式回退池内并在 note 里写明**，绝不静默换口径。
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
from typing import Optional, Tuple

# 平铺模块（与 trade_calendar / stock_name_table 同一挂载方式）
import stock_name_table as snt

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
SNAP_PATH = os.path.join(ROOT, "data", "market_breadth.json")
SCHEMA_VERSION = 1
MIN_UNIVERSE = 5000          # 与 snt.MIN_COUNT 同源；少于它是残池，不是全市场
CLOSE_HM = (15, 5)          # CST 收盘后 5 分钟才认账（避开 15:00~15:05 的集合竞价尾单）
SOURCE = snt.SOURCE

CST = dt.timezone(dt.timedelta(hours=8))     # 固定 +8，不读机器时区（项目铁律 B1）


def _now_cst() -> dt.datetime:
    return dt.datetime.now(CST)


def validate_snapshot(d: object, day: str) -> Tuple[bool, str]:
    """快照质量闸：任何一条不过 ⇒ 不许拿去判停荐。独立可测（S21 用）。"""
    if not isinstance(d, dict):
        return False, "快照不是对象"
    if d.get("schema_version") != SCHEMA_VERSION:
        return False, "schema_version 不匹配（%r）" % d.get("schema_version")
    if str(d.get("as_of") or "")[:10] != day:
        return False, "as_of=%s 不是决策日 %s" % (d.get("as_of"), day)
    if d.get("complete") is not True:
        return False, "complete != true（盘中/残缺快照）"
    if d.get("after_close") is not True:
        return False, "after_close != true（非收盘后数据）"
    total = d.get("total")
    if not isinstance(total, int) or total < MIN_UNIVERSE:
        return False, "total=%r < %d（源被截断，不是全市场）" % (total, MIN_UNIVERSE)
    r = d.get("up_ratio")
    if not isinstance(r, (int, float)) or not (0.0 <= float(r) <= 100.0):
        return False, "up_ratio 非法：%r" % (r,)
    up, down, flat = d.get("up"), d.get("down"), d.get("flat")
    if not all(isinstance(x, int) and x >= 0 for x in (up, down, flat)):
        return False, "up/down/flat 非法"
    if up + down + flat != total:
        return False, "up+down+flat(%d) != total(%d)" % (up + down + flat, total)
    return True, "OK"


def fetch_breadth(timeout: float = 15.0) -> dict:
    """抓一次全市场实时涨跌分布。返回统计 dict（不落盘）。

    复用 `stock_name_table._fetch_page`：同一 URL、同一三节点、同一页长探测。
    按 6 位代码去重（跨节点不会重复，但防源串页）。
    """
    seen = {}
    nodes = {}
    for node in snt.NODES:
        got = 0
        page_len = 0
        for page in range(1, snt.MAX_PAGES + 1):
            rows = snt._fetch_page(node, page, timeout=timeout)
            if not rows:
                break
            if not page_len:
                page_len = len(rows)
            for row in rows:
                code = str(row.get("code") or "").strip()
                if not re.fullmatch(r"\d{6}", code):
                    sym = str(row.get("symbol") or "").strip().lower()
                    code = re.sub(r"^(sh|sz|bj)", "", sym)
                if not re.fullmatch(r"\d{6}", code):
                    continue
                try:
                    pct = float(row.get("changepercent"))
                except (TypeError, ValueError):
                    continue
                seen[code] = pct
                got += 1
            if len(rows) < page_len:      # 短页 = 最后一页（与名称表同判据）
                break
        nodes[node] = got

    up = sum(1 for p in seen.values() if p > 0)
    down = sum(1 for p in seen.values() if p < 0)
    total = len(seen)
    return {
        "total": total,
        "up": up,
        "down": down,
        "flat": total - up - down,
        "up_ratio": round(up / total * 100.0, 4) if total else float("nan"),
        "nodes": nodes,
    }


def build_snapshot(stat: dict, day: str, now: dt.datetime) -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "as_of": day,
        "captured_at": now.isoformat(timespec="seconds"),
        "source": SOURCE,
        "nodes": stat["nodes"],
        "total": stat["total"], "up": stat["up"], "down": stat["down"],
        "flat": stat["flat"], "up_ratio": stat["up_ratio"],
        "complete": True,
        "after_close": True,
        "note": "全市场去重只数；changepercent>0 计涨、=0 计平（含停牌）；CST 收盘后采集。",
    }


def write_snapshot(snap: dict, path: str = SNAP_PATH) -> None:
    """原子写 + 读回逐字段比对（照 stock_name_table.write_payload）。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    text = json.dumps(snap, ensure_ascii=False, indent=1) + "\n"
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, path)
    with open(path, "r", encoding="utf-8") as f:
        back = json.load(f)
    if back != snap:
        raise ValueError("market_breadth 写后读回不一致，已中止（旧文件已被替换，请重跑采集）")


def load_breadth(day: str, path: str = SNAP_PATH) -> Optional[dict]:
    """只读当日**合格**快照；不合格一律 None（调用方必须显式回退）。"""
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return None
    ok, _ = validate_snapshot(d, day)
    return d if ok else None


def capture(day: Optional[str] = None, force: bool = False,
            timeout: float = 15.0, path: str = SNAP_PATH) -> Tuple[Optional[dict], str]:
    """抓并落盘当日快照。返回 (snap|None, reason)。

    幂等：当日已有合格快照 ⇒ 不联网直接返回（决策链 15:35 与日更 17:00 不会重复拉）。
    """
    now = _now_cst()
    day = day or now.date().isoformat()
    if not force:
        cached = load_breadth(day, path)
        if cached is not None:
            return cached, "当日已有合格快照（未重复拉取）"
    if day != now.date().isoformat():
        return None, "历史日 %s 不抓实时宽度（不许倒推）" % day
    if (now.hour, now.minute) < CLOSE_HM:
        return None, "未到 CST %02d:%02d 收盘线（现在 %s），盘中数据不当收盘事实" % (
            CLOSE_HM[0], CLOSE_HM[1], now.strftime("%H:%M"))
    stat = fetch_breadth(timeout=timeout)
    if stat["total"] < MIN_UNIVERSE:
        return None, "只拉到 %d 只（下限 %d），源被截断，拒绝落盘" % (stat["total"], MIN_UNIVERSE)
    snap = build_snapshot(stat, day, now)
    write_snapshot(snap, path)
    return snap, "已采集全市场 %d 只，上涨占比 %.2f%%" % (snap["total"], snap["up_ratio"])


def breadth_for_decision(day: str, allow_capture: bool = True,
                         timeout: float = 15.0,
                         path: str = SNAP_PATH) -> Tuple[Optional[dict], str]:
    """决策链唯一入口：先读当日合格快照，缺则现场抓；都失败就返回 (None, 原因)。

    ⚠️ 返回 None **不是错误**，是「口径不可用」——消费方必须回退池内并把 reason
       写进 note（见 decision_filter.decide_freeze），不许静默换口径。
    """
    cached = load_breadth(day, path)
    if cached is not None:
        return cached, "当日快照（全市场 %d 只）" % cached["total"]
    if not allow_capture:
        return None, "当日无合格全市场快照（离线模式，未抓）"
    try:
        return capture(day, timeout=timeout, path=path)
    except Exception as exc:                      # noqa: BLE001 —— 网络/写盘失败都要回退，不能拖垮决策
        return None, "全市场宽度采集失败：%s: %s" % (type(exc).__name__, exc)
