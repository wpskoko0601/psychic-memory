# -*- coding: utf-8 -*-
"""Point-in-time 指数成分（pit-universe-0.1.0，2026-10-25 甲方第一步第 1 项）。

【甲方原话】
「1. point-in-time 成分（中证指数官网有历史成分文件，可下载；不是 akshare 那个
    "当前成分"）——这是唯一一件你之前判"无数据"的，其实有官方源。」

【事实核对（2026-10-25 实测，中证官网 csindex.com.cn）】
官方源确实存在，但**不是一个"下载历史成分文件"的接口**，而是三条：
  ① `announcement/queryAnnouncementById?id=<公告id>`
     → 公告正文 + **enclosureList**（附件：调样名单 PDF / xlsx）
  ② `announcement/selectNoticeRe?indexCode=000300&lang=cn`
     → 该指数的**公告列表**（含历次"样本调整"公告 id）
  ③ `indexInfo/index-details-data?fileLang=0&indexCode=000300`
     → 文档分类，其中「样本列表」= cons.xls（**只有最新一份**）
实测：oss-ch 上按日期归档的 `closeweightlintiao/<date>/` 只有最新日期有效
（20261019 有效，20260612/20251212 等历史日期全 404）⇒ **没有"任意历史日成分"下载**。

⇒ **本模块的路线：逐次调样公告 → 增量维护成分时间轴**
  · 起点：中证官网 cons.xls（当前 300 只）+ 一条"该快照的生效日期"；
  · 每次调样公告的附件给出【调入 / 调出】⇒ 往前推一步就得到上一个时期的名单；
  · 往回推 N 次 ⇒ 得到 N 个历史快照，每个快照带**生效日期**。
  这是官方源的原生形态（公告就是官方发布的成分变更记录），
  比"猜一个 PIT"更可靠。

【两条替代路线（都试过，记录结论）】
  ✗ akshare `index_stock_cons_csindex` / `index_stock_cons_weight_csindex`
    → 只给**最新**快照（日期列全等于 20260930），没有历史。
  ✗ 静态文件按日期归档 → 历史日期全 404（实测 8 个日期）。
  ✓ 公告附件 → 每个公告带**明确的生效日**（正文写"于 X 月 X 日收市后生效"）
    + 调入调出名单附件。

【口径铁律】
1. **PIT 成分不是"某天的成分"，是"某天时点上生效的那一版名单"**。
   每个快照必须带 `effective_date`（生效日）与 `source_notice`（来源公告 id）。
2. **只往回推，不往前推**（往前推 = 未来信息，泄漏）。
3. 每次调样后必须**校验数量**：沪深300 恒 300 只；对不上就**如实报不一致**，
   不许凑数、不许静默。
4. 解析失败的附件（PDF 结构变、编码变）**跳过并记录**，不猜名单。

【离线可测】
`build_timeline` / `apply_change` / `validate_snapshot` 是纯函数，
可用合成数据离线自检（不联网）。
"""
from __future__ import annotations

import json
import math
import os
import re
import time
import urllib.parse
from typing import Dict, List, Optional, Sequence, Set, Tuple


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


__all__ = [
    "PIT_UNIVERSE_VERSION",
    "CONS_URL_TPL",
    "CSINDEX_HOME",
    "fetch_notice_list",
    "fetch_notice_detail",
    "parse_effective_date",
    "parse_adj_codes",
    "apply_change",
    "build_timeline",
    "validate_snapshot",
    "load_pit_timeline",
    "pit_as_of",
    "strip_html",
    "Timeline",
]

PIT_UNIVERSE_VERSION = "pit-universe-0.1.0"

CSINDEX_HOME = "https://www.csindex.com.cn/csindex-home"
CONS_URL_TPL = ("https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/"
                "file/autofile/cons/{code}cons.xls")

_HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"),
    "Referer": "https://www.csindex.com.cn/",
}


# ------------------------------------------------------------------ 纯函数 --
def apply_change(base: Sequence[str], adds: Sequence[str],
                 removes: Sequence[str]) -> List[str]:
    """一次成分调整：base + adds − removes，返回新名单（保持有序、去重）。

    · removes 里不在 base 的（如已经先被别的调整移出）**忽略**，不报错；
    · adds 里已经在 base 的**忽略**（重复公告的幂等保护）。
    """
    out = [c for c in base]
    seen = set(out)
    for c in adds:
        c = str(c).strip().zfill(6)
        if c and c not in seen:
            out.append(c)
            seen.add(c)
    rm = {str(c).strip().zfill(6) for c in removes}
    return [c for c in out if c not in rm]


def validate_snapshot(codes: Sequence[str], expected: Optional[int] = None,
                      effective_date: str = "", source_notice: str = "") -> Dict:
    """校验一个快照的完整性，返回如实报告（不抛异常、不凑数）。"""
    uniq = sorted({str(c).strip().zfill(6) for c in codes if str(c).strip()})
    dups = len(codes) - len(uniq)
    issues = []
    if dups:
        issues.append("有 %d 只重复" % dups)
    if expected is not None and len(uniq) != expected:
        issues.append("数量 %d ≠ 预期 %d" % (len(uniq), expected))
    return {
        "effective_date": effective_date,
        "source_notice": source_notice,
        "n": len(uniq),
        "expected": expected,
        "ok": not issues,
        "issues": issues,
        "codes": uniq,
    }


def strip_html(text: str) -> str:
    """把公告正文（富文本 HTML）剥成纯文本。

    ★ 中证公告正文里日期被 `<font>` 标签拆开，例：
      「于2025年11月<font>12</font><font>日收市后生效」
      不剥标签 ⇒ 正则永远匹配不上 ⇒ 生效日抽不到。
    """
    if not text:
        return ""
    s = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
    s = re.sub(r"(?i)<br\s*/?>", "\n", s)
    s = re.sub(r"(?i)</p>", "\n", s)
    s = re.sub(r"(?s)<[^>]+>", "", s)
    s = (s.replace("&nbsp;", " ").replace("&amp;", "&")
          .replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"'))
    return s.strip()


def parse_effective_date(text: str) -> Optional[str]:
    """从公告正文里抽「生效日」。

    典型句式：「于2025年12月12日收市后生效」「于2026年3月13日收市后生效」
    ⇒ 生效日 = 那天**收市后**（即下一个交易日开盘起生效新名单）。
    返回 YYYY-MM-DD；抽不到返回 None（**不猜**）。

    ★ 正文是富文本，日期被 <font> 拆开 ⇒ 先 strip_html 再匹配。
    """
    if not text:
        return None
    plain = strip_html(text)
    pats = [
        r"于\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*收市后生效",
        r"于\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*收市后生效",
        r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*收市后生效",
        r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*起生效",
        # ★ 临时调整句式：「自XX退市日起，对沪深300等指数进行样本调整」
        #   （实测 2025-07-25 / 2026-09-09 的临时调整公告）
        r"自\s*\S{2,12}?退市日起",
        r"自\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*起",
    ]
    for p in pats:
        m = re.search(p, plain)
        if not m:
            continue
        if m.lastindex is None:
            # 「自XX退市日起」没有日期 ⇒ 返回 None，让调用方回退到公告发布日
            return None
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return "%04d-%02d-%02d" % (y, mo, d)
    # 英文公告（实测 2026-01-06 的中证1000等临时调整公告为英文正文：
    #   "All changes will be implemented as of the close of Jan. 9, 2026"）
    en_pats = [
        r"as of the close of\s+([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})",
        r"close of\s+([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})",
    ]
    for p in en_pats:
        m = re.search(p, plain, re.IGNORECASE)
        if not m:
            continue
        mo = _EN_MONTHS.get(m.group(1).lower())
        if mo:
            d, y = int(m.group(2)), int(m.group(3))
            if 1 <= d <= 31:
                return "%04d-%02d-%02d" % (y, mo, d)
    return None


_EN_MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}


_CODE_PAT = re.compile(r"\b(\d{6})\b")


def parse_adj_codes(text: str) -> Tuple[List[str], List[str]]:
    """从调样公告正文里抽【调入】与【调出】代码。

    ★ 这条只做**兜底**：优先用附件（xlsx/pdf）解析，附件不可用时才用正文。
      正文抽代码容易把"备选名单"里的票也算进来 ⇒ 必须在正文里定位
      「调入」「调出」两个小节，只取小节内到下一个小节之间的 6 位代码。
    返回 (adds, removes)；抽不到返回 ([], [])（**不猜**）。
    """
    if not text:
        return [], []
    text = strip_html(text)

    def _section(start_kw, end_kws):
        i = text.find(start_kw)
        if i < 0:
            return ""
        j = len(text)
        for ek in end_kws:
            k = text.find(ek, i + len(start_kw))
            if 0 <= k < j:
                j = k
        return text[i:j]

    add_sec = _section("调入", ["调出", "备选", "附件", "其他"])
    rm_sec = _section("调出", ["备选", "附件", "其他"])
    adds = [c for c in _CODE_PAT.findall(add_sec)]
    removes = [c for c in _CODE_PAT.findall(rm_sec)]
    # 去掉出现在 add_sec 里的"调出"段误抓（同一小节里两个词都出现的情况）
    adds = [c for c in adds if c not in set(removes)]
    return sorted(set(adds)), sorted(set(removes))


def load_pit_timeline(path: str) -> Dict:
    """读落盘的 PIT 时间轴 → {"snapshots": [...], "dates": [...]}。

    供回测/筛选侧按 as-of 取当日生效成分（防幸存者偏差）。
    读不到就返回空 dict（调用方如实报「PIT 未就位」）。
    """
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f) or {}
    except (OSError, ValueError):
        return {}
    snaps = data.get("snapshots") or []
    snaps = [s for s in snaps if s.get("codes")]
    snaps.sort(key=lambda s: str(s.get("effective_date") or ""))
    return {"version": data.get("version", ""),
            "snapshots": snaps,
            "dates": [str(s.get("effective_date")) for s in snaps]}


def seed_current_constituents(path: str = "data/pit_universe.json",
                               index_codes: Sequence[str] = ("000300", "000905"),
                               effective_date: str = "") -> Dict:
    """取沪深300+500当前成分、合并为「可投资宇宙」单快照，落盘为 timeline 格式。

    2026-10-30 收口 P0-9 第一步：让 pit_universe 有真实数据可加载（之前只有框架、
    无数据）。数据来自 akshare（当前快照，非历史）；历史成分时间轴仍需按
    apply_change 走官方公告回溯（akshare 只给最新一份，见模块头说明）。

    返回 timeline dict（同 load_pit_timeline 格式）。取数失败返回空 dict 并如实记。
    """
    import akshare as ak  # 延迟导入：无网环境不强制依赖
    eff = effective_date or (_today() or "")
    union: set = set()
    for code in index_codes:
        try:
            df = ak.index_stock_cons_csindex(symbol=code)
            col = "成分券代码" if "成分券代码" in df.columns else df.columns[0]
            union.update(str(c) for c in df[col].tolist())
        except Exception as e:  # 单指数失败不影响其它
            print("[pit_universe] %s 取数失败：%s" % (code, e))
    if not union:
        return {}
    snaps = [{"index_code": "csi300+500", "effective_date": eff,
              "source_notice": "akshare-index_stock_cons_csindex(%s) union" % ",".join(index_codes),
              "codes": sorted(union), "n": len(union), "ok": True, "issues": []}]
    timeline = {"version": "pit-universe-0.1.0", "snapshots": snaps, "dates": [eff]}
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(timeline, f, ensure_ascii=False, indent=1)
    except OSError as e:
        print("[pit_universe] 落盘失败：%s" % e)
    return timeline


def _today() -> str:
    import datetime as _dt
    return _dt.date.today().isoformat()


def pit_as_of(timeline: Dict, day: str) -> Optional[List[str]]:
    """取某天**当时生效**的成分（as-of，防未来信息泄漏）。

    取生效日 ≤ day 的最后一个快照；day 早于最早快照 ⇒ None（不外推）。
    """
    snaps = (timeline or {}).get("snapshots") or []
    best = None
    for s in snaps:
        d = str(s.get("effective_date") or "")
        if d and d <= str(day):
            if best is None or d > str(best.get("effective_date") or ""):
                best = s
    if best is None:
        return None
    return sorted({str(c).strip() for c in (best.get("codes") or [])})


class Timeline(dict):
    """成分时间轴：[{effective_date, source_notice, codes, n, ok, issues}, ...]

    按 effective_date **升序**（最早在前）。这是 PIT 的唯一查询入口。
    """


def build_timeline(snapshots: Sequence[Dict]) -> Timeline:
    """把「快照序列」整理成时间轴（升序 + 校验）。

    snapshots: [{effective_date, codes, source_notice, expected}, ...]
    同一 effective_date 只保留最后一条（重复公告幂等）。
    """
    by_date: Dict[str, Dict] = {}
    for s in snapshots:
        d = str(s.get("effective_date") or "")
        if not d:
            continue
        by_date[d] = s          # 后来的覆盖先来的（同日多次调整取最后一次）
    out = []
    for d in sorted(by_date):
        s = by_date[d]
        rep = validate_snapshot(s.get("codes") or [], s.get("expected"),
                                d, str(s.get("source_notice") or ""))
        out.append(rep)
    return Timeline({"version": PIT_UNIVERSE_VERSION,
                     "snapshots": out,
                     "n_snapshots": len(out),
                     "dates": [x["effective_date"] for x in out]})


# ------------------------------------------------------------------ 取数 --
def _requests():
    import requests
    return requests


def fetch_notice_list(index_code: str = "000300", lang: str = "cn") -> List[Dict]:
    """取该指数的公告列表（含历次调样公告 id）。

    接口：`announcement/selectNoticeRe?indexCode=<code>&lang=<lang>`
    实测返回字段：id / title / theme / publishDate。
    ★ 该接口**每页只给几条**，且不是全量历史 ⇒ 需配合分页参数；
      参数名未确认（试过 pageNum/pageSize/currentPage 都无效，返回固定条数）。
      ⇒ 本函数返回**当前能拿到的全部**，并如实记 `truncated=True`：
        历史调样公告的完整清单仍需靠 queryAnnouncementByType 的 indexrebalancing
        分类补齐（在 fetch_rebalance_notices 里做）。
    """
    rs = _requests()
    url = "%s/announcement/selectNoticeRe?indexCode=%s&lang=%s" % (
        CSINDEX_HOME, index_code, lang)
    try:
        r = rs.get(url, headers=_HEADERS, timeout=30)
        data = (r.json() or {}).get("data") or []
    except Exception:                                       # noqa: BLE001
        return []
    return [d for d in data if isinstance(d, dict)]


def _post_page(rs, page: int, rows: int = 100,
               retries: int = 2) -> Optional[List[Dict]]:
    """POST 公告列表的**一页**。返回 list；拿不到返回 None（如实区分「空」与「失败」）。

    ★ WAF 会拦（403 + 攻击页 HTML）⇒ 退避重试；
      重试仍失败 ⇒ 返回 None（**不是**空 list —— 空 list 表示真的没数据）。
    """
    body = {
        "lang": "cn", "classlist": [], "indexlist": [],
        "page": {"desc": "", "key": "", "page": page, "rows": rows},
        "related_topics": [], "typelist": [],
    }
    url = "%s/announcement/queryAnnouncementByVonew" % CSINDEX_HOME
    for attempt in range(retries):
        try:
            r = rs.post(url,
                        headers=dict(_HEADERS,
                                     **{"Content-Type": "application/json;charset=UTF-8"}),
                        json=body, timeout=40)
            if r.status_code == 200:
                data = (r.json() or {}).get("data")
                if isinstance(data, list):
                    return [x for x in data if isinstance(x, dict)]
                if isinstance(data, dict):
                    return [x for x in (data.get("list") or data.get("rows")
                                        or data.get("records") or [])
                            if isinstance(x, dict)]
                return []
            time.sleep(8.0 * (attempt + 1))
        except Exception:                                   # noqa: BLE001
            time.sleep(8.0 * (attempt + 1))
    return None


def fetch_rebalance_notices(index_code: str = "000300",
                            max_pages: int = 60,
                            cache_path: Optional[str] = None) -> List[Dict]:
    """取**调样类**公告全集（theme=index_rebalance）。

    接口 A：`announcement/selectNoticeRe?indexCode=<code>&lang=<lang>`
      → 只给 3~5 条，且分页参数无效（实测 pageNum/pageSize/currentPage 全无效）。

    接口 B（★ 正路）：`announcement/queryAnnouncementByVonew`（**POST**）
      页面自己的请求体（抓自官网，2026-10-25 实测）：
          {"lang":"cn","classlist":[],"indexlist":[],
           "page":{"desc":"","key":"","page":N,"rows":M},
           "related_topics":[],"typelist":[]}
      → **分页真实生效**，data 直接是 list；rows=100 时实测可翻到 2014-03
        （page 1 = 2026-10~2026-01，page 12 = 2021-02~2020-11，
          page 20 = 2018-07~2018-02，page 30 = 2014-11~2014-03）。
      ★ GET 的 queryAnnouncementByType 固定只给 5 条最新，分页参数全无效。

    返回：按 publishDate **降序**（新→旧）—— 倒推需要从最近那次开始。
    """
    rs = _requests()
    seen: Dict[int, Dict] = {}

    # --- 断点续传：已抓到的公告落缓存 ---
    #    ★ WAF 会中途挡 POST 分页（实测连发 6 页后第 7 页被拦，冷却才恢复）。
    #      一轮从头拉只能拿到前 ~600 条 ⇒ 深度历史永远补不齐。
    #      ⇒ 策略：**头部刷新 + 缓存保留**
    #        · 每次只拉前 head_pages 页（拿最新的，防新公告漏掉）
    #        · 历史部分靠缓存累积（首次抓时逐轮加深）
    #        · next_page 记在缓存里，下次从那儿继续往深里翻
    head_pages = 3
    if cache_path and os.path.exists(cache_path):
        try:
            with open(cache_path, encoding="utf-8") as f:
                blob = json.load(f) or {}
            for it in (blob.get("notices") or []):
                if isinstance(it, dict) and it.get("id"):
                    seen[int(it["id"])] = it
            cached_next = max(1, int(blob.get("next_page") or 1))
            if seen:
                print("PIT 公告缓存 %d 条（next_page=%d）"
                      % (len(seen), cached_next))
        except Exception:                                   # noqa: BLE001
            pass
    else:
        cached_next = 1
    def _save_cache(next_page: int):
        if not cache_path:
            return
        try:
            os.makedirs(os.path.dirname(cache_path), exist_ok=True)
            with open(cache_path, "wb") as f:
                f.write(json.dumps({"notices": list(seen.values()),
                                    "next_page": int(next_page)},
                                   ensure_ascii=False).encode("utf-8"))
        except Exception:                                   # noqa: BLE001
            pass

    # --- 接口 B：POST 分页拉全量 ---
    #   实测：data 直接是 list；rows 可调（20 / 100 都行，100 更快）。
    #   页面自己的 rows=5；我们用 rows=100 拉全量（实测 1195 条，覆盖到 2020-11）。
    try:
        # ── 阶段 1：头部刷新（前 head_pages 页，拿最新的）──
        for page in range(1, head_pages + 1):
            lst = _post_page(rs, page)
            if lst is None:
                break
            if not lst:
                break
            for it in lst:
                if isinstance(it, dict) and it.get("id"):
                    seen[int(it["id"])] = it
            _save_cache(page + 1)
            time.sleep(0.4)

        # ── 阶段 2：往深里翻（从缓存记的 next_page 起）──
        #    每次只推进几页（WAF 会在中途挡），下一轮继续。
        deep_pages = max(0, min(max_pages - cached_next + 1, 6))
        for k in range(deep_pages):
            page = cached_next + k
            lst = _post_page(rs, page)
            if lst is None:
                break
            if not lst:
                break
            before = len(seen)
            for it in lst:
                if isinstance(it, dict) and it.get("id"):
                    seen[int(it["id"])] = it
            if len(seen) == before:
                break
            _save_cache(page + 1)
            time.sleep(0.4)
    except Exception:                                       # noqa: BLE001
        pass

    # --- 接口 A：兜底补该指数的公告（POST 挂了也能拿到少数几条）---
    try:
        r = rs.get("%s/announcement/selectNoticeRe?indexCode=%s&lang=cn"
                   % (CSINDEX_HOME, index_code), headers=_HEADERS, timeout=30)
        for it in ((r.json() or {}).get("data") or []):
            if isinstance(it, dict) and it.get("id"):
                seen[int(it["id"])] = it
    except Exception:                                       # noqa: BLE001
        pass

    out = sorted(seen.values(),
                 key=lambda d: str(d.get("publishDate") or ""), reverse=True)
    return out


def fetch_latest_notices_by_index(
        index_codes=("000300", "000905", "000852", "000510", "000906")) -> List[Dict]:
    """按指数取**最新几条**公告（接口 A：selectNoticeRe，按 publishDate 降序）。

    ★ 为什么需要它：POST 流（queryAnnouncementByVonew）会**系统性漏掉**
      「关于中证1000等指数样本临时调整的公告」这类公告 —— 实测
      2026-01-06(3006028，中证500 调出 600079/调入 688037) 与
      2026-10-08(3006261，中证500 调出 600363/调入 301297)
      都不在 POST 前 100 条里，只有按指数的接口 A 能捞到。
      ⇒ 作为 POST 流的**补充源**（只补最新几条，深历史靠缓存累积）。
    """
    rs = _requests()
    seen: Dict[int, Dict] = {}
    for code in index_codes:
        try:
            r = rs.get("%s/announcement/selectNoticeRe?indexCode=%s&lang=cn"
                       % (CSINDEX_HOME, code), headers=_HEADERS, timeout=30)
            for it in ((r.json() or {}).get("data") or []):
                if isinstance(it, dict) and it.get("id"):
                    seen[int(it["id"])] = it
        except Exception:                                   # noqa: BLE001
            pass
        time.sleep(0.8)
    return sorted(seen.values(),
                  key=lambda d: str(d.get("publishDate") or ""), reverse=True)


def fetch_notice_detail(notice_id: int, retries: int = 4,
                         base_sleep: float = 6.0) -> Dict:
    """取公告详情（含正文 content 与附件 enclosureList）。

    ★ 中证官网有 WAF：高频请求会返回 **403 + 攻击页 HTML**（不是 JSON）。
      实测：连续请求 ⇒ 403；冷却几分钟后单发 ⇒ 200。
      ⇒ 这里必须**低频 + 指数退避重试**，且只在非 200 时才重试。
    ★ 403 的返回体是 HTML，`r.json()` 会抛 ⇒ 被 except 吞成空 dict，
      表现出来就是「公告取不到详情」，与「公告不存在」无法区分。
      ⇒ 本函数返回空 dict 时，调用方无法判断原因；这里额外提供
      `fetch_notice_detail_status` 供诊断用。
    """
    rs = _requests()
    url = "%s/announcement/queryAnnouncementById?id=%s" % (CSINDEX_HOME, notice_id)
    for attempt in range(retries):
        try:
            r = rs.get(url, headers=_HEADERS, timeout=30)
            if r.status_code == 200:
                return (r.json() or {}).get("data") or {}
            # 403 = 被 WAF 挡 ⇒ 退避后重试（冷却即可恢复）
            if r.status_code in (403, 429, 503):
                wait = base_sleep * (attempt + 1)
                time.sleep(wait)
                continue
            return {}
        except Exception:                                   # noqa: BLE001
            time.sleep(base_sleep * (attempt + 1))
    return {}


def fetch_current_cons(index_code: str = "000300") -> List[str]:
    """取当前成分（cons.xls）—— 时间轴的起点。"""
    import io as _io
    try:
        import pandas as pd
    except ImportError:
        return []
    rs = _requests()
    url = CONS_URL_TPL.format(code=index_code)
    try:
        r = rs.get(url, headers=_HEADERS, timeout=40)
        if r.status_code != 200 or len(r.content) < 1000:
            return []
        df = pd.read_excel(_io.BytesIO(r.content))
    except Exception:                                       # noqa: BLE001
        return []
    col = None
    for c in df.columns:
        if "成份券代码" in str(c) or "Constituent Code" in str(c):
            col = c
            break
    if col is None:
        return []
    out = []
    for v in df[col].tolist():
        s = str(v).strip()
        if s.endswith(".0"):
            s = s[:-2]
        s = s.zfill(6)
        if s.isdigit():
            out.append(s)
    return sorted(set(out))


def download_enclosure(url: str, dest: str) -> bool:
    """下载公告附件（中文文件名必须 URL 编码，否则 404）。"""
    rs = _requests()
    enc = urllib.parse.quote(url, safe=":/")
    try:
        r = rs.get(enc, headers=_HEADERS, timeout=60)
        if r.status_code != 200 or len(r.content) < 200:
            return False
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(r.content)
        return True
    except Exception:                                       # noqa: BLE001
        return False
