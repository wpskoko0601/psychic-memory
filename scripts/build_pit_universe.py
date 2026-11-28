# -*- coding: utf-8 -*-
"""PIT 成分时间轴构建（pit-build-0.1.0，2026-10-25 甲方第一步第 1 项）。

【做什么】
把中证官网的**历次调样公告**倒推成一条 point-in-time 成分时间轴：

    当前 cons.xls（300 只，生效日 = 取数日）
      ← 倒推 T 次调样公告：每次「调出 X 只、调入 Y 只」反向应用
      = 得到 T+1 个历史快照，每个带**生效日期**

倒推的正确性判据（写死）：
  · 每次倒推后**数量必须仍是 300**（沪深300 恒定样本数）；
    对不上就**停在那一步并如实报**，不再往回推（宁可少几个快照，
    也不能给一个数量错误的名单）。
  · 快照的**生效日期**取公告正文的「于 X 月 X 日收市后生效」。
  · 所有快照按生效日**升序**（最早在前）—— as-of 查询从后往前找。

【为什么必须倒推而不是直接下载】
实测（2026-10-25）：中证官网的静态成分文件只有「当前」一份；
按日期归档的路径（closeweightlintiao/<date>/）历史日期全 404；
akshare 的 csindex 接口也只给当前快照。
⇒ 官方源的原生形态就是**调样公告**，倒推是唯一能拿到历史 PIT 的正路。

【产物】
data/pit_universe.json —— 时间轴 + 每个快照的校验结论 + 来源公告 id
"""
from __future__ import annotations

import io
import json
import os
import sys
import time
from typing import Dict, List, Optional, Sequence, Tuple

# ROOT = 仓根（本脚本在 <仓根>/scripts/ 下 ⇒ 退两层）
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))

from quant.data import pit_universe as PU       # noqa: E402
from quant.data import pit_parse as PP          # noqa: E402

OUT_JSON = os.path.join(ROOT, "data", "pit_universe.json")
CACHE_DIR = os.path.join(ROOT, "_cache", "pit_attach")

BUILD_VERSION = "pit-build-0.1.0"

# 沪深300 恒定样本数
HS300_N = 300


def _cache_path(notice_id: int, url: str) -> str:
    ext = ".pdf" if url.lower().endswith(".pdf") else (
        ".xlsx" if url.lower().endswith(".xlsx") else ".bin")
    return os.path.join(CACHE_DIR, "%d%s" % (notice_id, ext))


def parse_notice(notice_id: int, detail: Dict,
                 want_code: str = "000300") -> Dict:
    """解析一条调样公告 → 该指数的 {removes, adds, effective_date}。

    【降级纪律】只有**附件解析**的结果可以进倒推（usable=True）。
    正文抽取容易把「备选名单」里的票算进来 ⇒ 精度不足，
    标记 source="text" / usable=False，**只记录不倒推**。
    """
    out = {"notice_id": notice_id, "title": detail.get("title", ""),
           "publish_date": detail.get("publishDate", ""),
           "effective_date": PU.parse_effective_date(detail.get("content") or ""),
           "removes": [], "adds": [], "source": None, "note": "",
           "usable": False, "eff_basis": "正文生效日"}

    # ★ 临时调整公告没有「收市后生效」句式（写的是「自XX退市日起」）
    #   ⇒ 生效日回退到**公告发布日**，并标记 eff_basis="公告发布日(弱口径)"，
    #     让下游知道这一条不是精确生效日。
    if not out["effective_date"]:
        out["effective_date"] = str(detail.get("publishDate") or "")[:10] or None
        out["eff_basis"] = "公告发布日(弱口径)"

    enc = detail.get("enclosureList") or []
    for att in enc:
        url = att.get("fileUrl") or ""
        if not url:
            continue
        dest = _cache_path(notice_id, url)
        if not os.path.exists(dest):
            if not PU.download_enclosure(url, dest):
                continue
        low = url.lower()
        if low.endswith(".xlsx") or low.endswith(".xls"):
            # ★ xlsx = **结构化表**（指数代码 | 简称 | 调出 | 名 | 调入 | 名）
            #   → 按指数代码精确取，不用 PDF 的小节解析
            res = PP.parse_xlsx_table(dest)
            if want_code in res:
                v = res[want_code]
                out["removes"] = v["removes"]
                out["adds"] = v["adds"]
                out["source"] = "xlsx"
                out["usable"] = True
                out["note"] = "xlsx 结构化解析（%d 字节）" % (
                    os.path.getsize(dest) if os.path.exists(dest) else 0)
                return out
            continue
        if low.endswith(".pdf"):
            text = PP.pdf_to_text(dest)
        else:
            continue
        if not text:
            continue
        res = PP.parse_attachment_text(text)
        if want_code in res:
            v = res[want_code]
            out["removes"] = v["removes"]
            out["adds"] = v["adds"]
            out["source"] = "attachment"
            out["usable"] = True
            out["note"] = "附件 PDF 小节解析（%d 字节）" % (
                os.path.getsize(dest) if os.path.exists(dest) else 0)
            return out

    # 附件没解析出 ⇒ 退回正文（**不用于倒推**，只如实留痕）
    tr, ta = PU.parse_adj_codes(detail.get("content") or "")
    if tr or ta:
        out["removes"], out["adds"] = tr, ta
        out["source"] = "text"
        out["note"] = ("附件未解析出，退回公告正文抽取（精度低：可能混入备选名单）"
                       "→ 不用于倒推")
    else:
        out["note"] = "附件与正文都没解析出调入调出"
    return out


def build_timeline(index_code: str = "000300", max_back: int = 24,
                   notices: Optional[Sequence[Dict]] = None,
                   verbose: bool = True) -> Dict:
    """构建 PIT 时间轴。

    max_back: 往回倒推多少次调样（每次 = 半年 ⇒ 24 次 = 12 年）。
    notices: 已抓到的公告列表（None ⇒ 自己抓）。
    """
    t0 = time.time()
    if notices is None:
        notices = PU.fetch_rebalance_notices(
            index_code, max_pages=60,
            cache_path=os.path.join(CACHE_DIR, "notices.json"))
    if verbose:
        print("候选调样公告 %d 条" % len(notices))

    # 只保留调样类 + 标题含沪深300 的公告
    picked = []
    for n in notices:
        title = str(n.get("title") or "")
        theme = str(n.get("theme") or "")
        if "沪深300" not in title:
            continue
        if theme != "指数调样" and "指数调样" not in theme:
            # 主题不是调样，但标题明确说沪深300 样本调整 ⇒ 也收（临时调整类）
            if not ("样本" in title and ("调整" in title or "调样" in title)):
                continue
        picked.append(n)
    # ★ 必须**新→旧**排序：倒推要从最近那次调样开始反向应用。
    picked.sort(key=lambda n: str(n.get("publishDate") or ""), reverse=True)
    if verbose:
        print("沪深300 调样候选 %d 条" % len(picked))
        for n in picked[:30]:
            print("   [%s] %s  %s" % (str(n.get("publishDate") or "")[:10],
                                      n.get("id"), (n.get("title") or "")[:44]))

    # 取当前成分作为时间轴起点
    current = PU.fetch_current_cons(index_code)
    if not current:
        return {"ok": False, "reason": "取不到当前成分（cons.xls）"}
    if verbose:
        print("当前成分 %d 只" % len(current))

    # 逐条取详情 + 解析（从新到旧 ⇒ 公告列表已是时间倒序）
    parsed: List[Dict] = []
    for n in picked:
        nid = int(n.get("id"))
        detail = PU.fetch_notice_detail(nid)
        if not detail:
            if verbose:
                print("  公告 %d 取不到详情（跳过，可能被 WAF 限流）" % nid)
            time.sleep(4.0)
            continue
        p = parse_notice(nid, detail, want_code=index_code)
        if p["source"] is None:
            if verbose:
                print("  公告 %d 解析不出调入调出（跳过）：%s"
                      % (nid, (p["title"] or "")[:36]))
            time.sleep(2.0)
            continue
        if not p["usable"]:
            if verbose:
                print("  公告 %d 降级为正文抽取（不倒推）：调出%d 调入%d — %s"
                      % (nid, len(p["removes"]), len(p["adds"]),
                         (p["title"] or "")[:32]))
            time.sleep(2.0)
            continue
        if verbose:
            print("  公告 %d %s 生效%s 调出%d 调入%d (%s)"
                  % (nid, (p["publish_date"] or "")[:10],
                     p["effective_date"] or "?", len(p["removes"]),
                     len(p["adds"]), p["source"]))
        parsed.append(p)
        time.sleep(2.5)

    # ★ 倒推：当前名单 ← 反向应用最近一次调样 ← 更早的一次 …
    snaps: List[Dict] = []
    codes = list(current)
    # 起点快照也走 validate_snapshot 统一口径（否则首个快照缺 "ok" 键，
    # 后面 n_ok 统计会 KeyError）
    base_rep = PU.validate_snapshot(codes, HS300_N, time.strftime("%Y-%m-%d"),
                                     "cons.xls@current")
    base_rep["source_kind"] = "cons.xls"
    base_rep["note"] = "当前成分快照（官方 cons.xls），倒推的时间轴起点"
    snaps.append(base_rep)
    # ★ 倒推必须**按生效日**从新到旧排序（不是按公告列表顺序）：
    #   临时调整（如 2026-09 吸收合并）的生效日可能落在两次定期调整之间，
    #   顺序错了 ⇒ 名单对不上 ⇒ 数量校验会挂。
    ordered = sorted(parsed, key=lambda p: (str(p.get("effective_date") or ""),
                                             str(p.get("publish_date") or "")), reverse=True)
    for p in ordered:
        if len(snaps) > max_back:
            break
        # 反向应用：把当时的 adds 移出、removes 移回
        prev = PU.apply_change(codes, adds=p["removes"], removes=p["adds"])
        eff = p["effective_date"] or p["publish_date"]
        rep = PU.validate_snapshot(prev, HS300_N, eff,
                                    str(p["notice_id"]))
        rep["source_notice"] = str(p["notice_id"])
        rep["source_kind"] = p["source"]
        rep["eff_basis"] = p.get("eff_basis", "")
        rep["title"] = p["title"]
        snaps.append(rep)
        if verbose:
            print("  倒推出快照 %s：%d 只 %s [%s 调出%d 调入%d]"
                  % (eff, rep["n"], "OK" if rep["ok"] else "!! " + ";".join(rep["issues"]),
                     p["source"], len(p["removes"]), len(p["adds"])))
        if not rep["ok"]:
            if verbose:
                print("  !! 数量校验不过，停止倒推（不产出数量错误的快照）")
            break
        codes = prev

    # 升序（最早在前）
    snaps.sort(key=lambda s: str(s.get("effective_date") or ""))

    # 统计
    n_ok = sum(1 for s in snaps if s.get("ok"))
    out = {
        "version": BUILD_VERSION,
        "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
        "index_code": index_code,
        "n_snapshots": len(snaps),
        "n_ok": n_ok,
        "n_broken": len(snaps) - n_ok,
        "date_range": [snaps[0]["effective_date"] if snaps else None,
                       snaps[-1]["effective_date"] if snaps else None],
        "snapshots": snaps,
        "elapsed_sec": round(time.time() - t0, 1),
        "source": "中证指数官网调样公告附件（oss-ch）+ cons.xls",
        "caveat": ("PIT 由官方调样公告倒推得到；每个快照都带生效日与来源公告 id。"
                   "倒推只在公告覆盖的区间内有效，区间外无 PIT 可用。"),
    }
    return out


def as_of(snapshots: Sequence[Dict], day: str) -> Optional[List[str]]:
    """取某天**当时生效**的成分（as-of 查询，防未来信息泄漏）。

    取生效日 ≤ day 的最后一个快照。找不到（day 早于最早快照）⇒ None。
    """
    best = None
    for s in snapshots:
        d = str(s.get("effective_date") or "")
        if d and d <= day:
            if best is None or d > str(best.get("effective_date") or ""):
                best = s
    if best is None:
        return None
    return list(best.get("codes") or [])


def main() -> int:
    out = build_timeline("000300", max_back=24)
    if not out.get("n_snapshots"):
        print("!! 未能构建任何快照：%s" % out.get("reason"))
        return 1
    with open(OUT_JSON, "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print("\n→ %s" % os.path.relpath(OUT_JSON, ROOT))
    print("  快照 %d 个（有效 %d）· 区间 %s ~ %s · 耗时 %.0fs"
          % (out["n_snapshots"], out["n_ok"], out["date_range"][0],
             out["date_range"][1], out["elapsed_sec"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
