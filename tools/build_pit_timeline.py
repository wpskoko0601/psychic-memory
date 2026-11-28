# -*- coding: utf-8 -*-
"""P0-9 历史成分时间轴构建器（官方公告回溯，pit-universe-0.1.0）。

路线（见 src/quant/data/pit_universe.py 模块头）：
  当前快照(akshare) → 逐次调样公告（中证官网） → 解析附件(调入/调出)
  → 从当前反向回溯 → 生成带生效日的 PIT 时间轴 → 落盘 data/pit_universe.json。

用法：
  python tools/build_pit_timeline.py [--max-pages N] [--cache CACHE.json] [--no-persist]

产物格式（与 pit_universe.load_pit_timeline 兼容）：
  {"version": "pit-universe-0.1.0",
   "snapshots": [{"index_code":"csi300+500","effective_date":"YYYY-MM-DD",
                  "source_notice":"...","codes":[...union...],
                  "n":<union>,"n300":<>, "n500":<>, "ok":bool,"issues":[...]}],
   "dates":[...]}
  codes = 沪深300 ∪ 中证500（可投资宇宙）；按 effective_date 升序。
"""
from __future__ import annotations
import argparse, json, os, re, sys, time
from typing import Dict, List, Optional, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "src"))

from quant.data import pit_universe as P

TARGETS = {"000300": "沪深300", "000905": "中证500"}
INDEX_CODES = list(TARGETS.keys())
CACHE_PATH = os.path.join(ROOT, ".tmp", "pit_notices_cache.json")


def _norm_code(x) -> str:
    s = str(x).strip()
    if s.endswith(".0"):
        s = s[:-2]
    s = s.zfill(6)
    return s if s.isdigit() else ""


# ---------------------------------------------------------- 附件解析 ----------
def parse_attachment(path: str, kind: str) -> Dict[str, Tuple[List[str], List[str]]]:
    """返回 {指数代码: (adds, removes)}。支持 PDF / XLSX。"""
    if kind.lower() == "xlsx":
        return _parse_xlsx(path)
    return _parse_pdf(path)


def _parse_pdf(path: str) -> Dict[str, Tuple[List[str], List[str]]]:
    import pdfplumber
    out: Dict[str, Tuple[List[str], List[str]]] = {}
    with pdfplumber.open(path) as pdf:
        full = "\n".join((pg.extract_text() or "") for pg in pdf.pages)
    parts = re.split(r"(.+?)指数样本调整名单：", full)
    for i in range(1, len(parts), 2):
        name = parts[i].strip()
        body = parts[i + 1]
        code = next((c for c, nm in TARGETS.items() if nm in name), None)
        if code is None:
            continue
        adds, removes = [], []
        for line in body.splitlines():
            line = line.strip()
            if not line or "证券代码" in line or "证券名称" in line:
                continue
            codes = re.findall(r"\b(\d{6})\b", line)
            # 每行：调出 调出名 调入 调入名 → 偶位=调出，奇位=调入
            for k, c in enumerate(codes):
                (removes if k % 2 == 0 else adds).append(c)
        out[code] = (sorted(set(adds)), sorted(set(removes)))
    return out


def _parse_xlsx(path: str) -> Dict[str, Tuple[List[str], List[str]]]:
    """解析样本调整 XLSX。

    支持三种列布局（实测都存在）：
      · 布局A 列式：6/10 列 [指数代码,指数简称, 调出码,调出名(×2), 调入码,调入名(×2)]
        （定期调整/临时调整附件，两行表头：区段头"调出/调入" + 子头"证券代码"）
      · 布局B 双sheet：sheet 名即方向（"调入"/"调出" 或 "Addition"/"Deletion"），
        每 sheet 四列 [指数代码,指数简称,证券代码,证券简称]（实测 2026-01-06/3006028、
        2026-10-08/3006261 的"中证1000等指数样本临时调整"附件）
      · 无调出/调入表头（如备选名单）⇒ 返回空。
    """
    import pandas as pd
    xl = pd.ExcelFile(path)
    # ---- 布局B：sheet 名即方向 ----
    _ADD_SHEETS = {"调入", "addition", "add", "additions", "included"}
    _DEL_SHEETS = {"调出", "deletion", "delete", "deletions", "removal", "excluded"}
    dir_sheets = {}
    for sh in xl.sheet_names:
        s = str(sh).strip().lower()
        if s in _ADD_SHEETS:
            dir_sheets[sh] = "add"
        elif s in _DEL_SHEETS:
            dir_sheets[sh] = "remove"
    if dir_sheets:
        out: Dict[str, Tuple[List[str], List[str]]] = {}
        for sh, direction in dir_sheets.items():
            df = xl.parse(sh, header=None)
            for i in range(len(df)):
                row = [str(c).strip() for c in df.iloc[i].tolist()]
                if len(row) < 3:
                    continue
                ic = _norm_code(row[0])
                if ic not in TARGETS:
                    continue
                code = _norm_code(row[2])
                if not code:
                    continue
                cur = out.setdefault(ic, ([], []))
                cur[0 if direction == "add" else 1].append(code)
        return {c: (sorted(set(v[0])), sorted(set(v[1]))) for c, v in out.items()}
    # ---- 布局A：列式 ----
    out = {}
    df = xl.parse(xl.sheet_names[0], header=None)
    rows = [list(df.iloc[i].tolist()) for i in range(len(df))]
    # 区段头行（含「调入」）
    hsec = next((r for r in rows if any("调入" in str(c) for c in r)
                 and any("调出" in str(c) for c in r)), None)
    if hsec is None:
        return {}                       # 无调出/调入 → 非调整清单（如备选名单）
    j_tiao = next((j for j, c in enumerate(hsec) if "调入" in str(c)), None)
    # 子头行（含「证券代码」）→ 所有码列
    hsub = next((r for r in rows if any(str(c).strip() == "证券代码" for c in r)), None)
    if hsub is None:
        return {}
    code_cols = [j for j, c in enumerate(hsub) if str(c).strip() == "证券代码"]
    chu_cols = [c for c in code_cols if j_tiao is None or c < j_tiao]
    tiao_cols = [c for c in code_cols if j_tiao is not None and c >= j_tiao]
    for r in rows:
        ic = _norm_code(r[0]) if r else ""
        if ic not in TARGETS:
            continue
        vals = [str(c).strip() for c in r]
        removes = [vals[c] for c in chu_cols if c < len(vals) and _norm_code(vals[c])]
        adds = [vals[c] for c in tiao_cols if c < len(vals) and _norm_code(vals[c])]
        cur = out.setdefault(ic, ([], []))
        cur[0].extend(adds)
        cur[1].extend(removes)
    return {c: (sorted(set(v[0])), sorted(set(v[1]))) for c, v in out.items()}


# ---------------------------------------------------------- 抓取单条公告 ------
def harvest_notice(n: Dict, tmpdir: str) -> Optional[Dict]:
    """抓一条 沪深300 调样公告 → 解析出 {eff, by_index:{code:(adds,removes)}, note}。"""
    nid = n.get("id")
    if not nid:
        return None
    detail = P.fetch_notice_detail(nid)
    if not detail:
        return {"error": "detail_empty", "id": nid}
    content = detail.get("content") or ""
    eff = P.parse_effective_date(content)
    note = ""
    if eff is None:
        # 临时调整（退市日未知）→ 回退公告发布日并标注（模块头铁律允许）
        eff = str(n.get("publishDate") or "")[:10]
        note = "退市日未知,回退发布日"
    encl = detail.get("enclosureList") or []
    if not encl:
        return {"error": "no_enclosure", "id": nid, "eff": eff}
    fmeta = encl[0]
    fname = fmeta.get("fileName", "")
    url = fmeta.get("fileUrl", "")
    kind = "xlsx" if fname.lower().endswith(".xlsx") else "pdf"
    dest = os.path.join(tmpdir, "notice_%s.%s" % (nid, kind))
    # 附件下载带退避（WAF 会拦）
    for attempt in range(4):
        if P.download_enclosure(url, dest):
            break
        time.sleep(6.0 * (attempt + 1))
    else:
        return {"error": "enclosure_dl_fail", "id": nid, "eff": eff}
    try:
        by_index = parse_attachment(dest, kind)
    except Exception as e:  # noqa: BLE001
        return {"error": "parse_fail:%s" % e, "id": nid, "eff": eff}
    return {"id": nid, "eff": eff, "note": note,
            "title": n.get("title") or "", "by_index": by_index}


# ---------------------------------------------------------- 主流程 ------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--max-pages", type=int, default=40)
    ap.add_argument("--cache", default=CACHE_PATH)
    ap.add_argument("--harvest-cache", default=os.path.join(ROOT, ".tmp", "pit_harvest_cache.json"))
    ap.add_argument("--force-harvest", action="store_true")
    ap.add_argument("--no-persist", action="store_true")
    ap.add_argument("--supplements", default=os.path.join(ROOT, "data", "pit_supplements.json"),
                    help="补充登记文件：POST公告流抓不到、经官方附件/快照核实的调样")
    ap.add_argument("--since", default="2022-06-01",
                    help="只抓该日期之后发布的调样公告（回溯深度下限，再老的不影响时间轴；"
                         "2022-06 之前含已被'不实施'通知取消的 2021-04 公告，且 2021/2022 公告"
                         "对 2023+ 回溯窗口无影响）")
    args = ap.parse_args()

    tmpdir = os.path.join(ROOT, ".tmp")
    os.makedirs(tmpdir, exist_ok=True)

    # 1) 抓公告（缓存续传，尽量往深里翻）
    notices = P.fetch_rebalance_notices(index_code="000300",
                                        max_pages=args.max_pages,
                                        cache_path=args.cache)
    # 补充源：按指数的接口A（POST 流会漏"中证1000等指数样本临时调整"类公告）
    known_ids = {int(n["id"]) for n in notices if n.get("id")}
    extra = P.fetch_latest_notices_by_index()
    for n in extra:
        if int(n["id"]) not in known_ids:
            notices.append(n)
    print("   接口A补充 %d 条（POST流外的按指数最新公告）" % len(extra))

    # 筛样本调整类。
    # ★ 不能只认"沪深300"标题："关于中证1000等指数样本临时调整的公告"同样改中证500，
    #   实测 2026-01-06/3006028、2026-10-08/3006261 两条就是这么漏掉的
    #   （后果：600363/600079 的调出、301297/688037 的调入全部缺失，回溯数量漂移）。
    # ★ 预过滤：只保留标题带大指数族关键词的（"等指数"会隐藏其余受影响指数，
    #   中证1000/A500/800/全指 等族都可能连带改中证500），且不早于 --since。
    FAMILY_KW = ("沪深300", "中证500", "中证1000", "中证A500", "中证A50",
                 "中证A100", "中证800", "中证全指", "中证200", "中证700")
    reb = [x for x in notices
           if "样本" in (x.get("title") or "")
           and ("调整" in (x.get("title") or "") or "调样" in (x.get("title") or ""))
           and any(kw in (x.get("title") or "") for kw in FAMILY_KW)
           and str(x.get("publishDate") or "")[:10] >= args.since]
    print("[1] 样本调整类公告候选 %d 条（起始 %s，大指数族预过滤）" % (len(reb), args.since))

    # 补充登记：POST公告流抓不到的调样（经官方附件/快照核实）
    supp_notices, supp_changes = [], []
    if os.path.exists(args.supplements):
        try:
            with open(args.supplements, encoding="utf-8") as f:
                blob = json.load(f) or {}
            supp_notices = blob.get("notices") or []
            supp_changes = blob.get("changes") or []
            print("   补充登记：%d 条公告 + %d 项直接变更（%s）"
                  % (len(supp_notices), len(supp_changes), args.supplements))
        except Exception as e:  # noqa: BLE001
            print("   [警告] 补充登记文件读取失败：%s" % e)

    # 抓取结果缓存：harvest 一次落盘，后续秒级复用（避开 WAF 反复退避）
    #   ★ 增量合并：只抓缓存里没有的 id，重跑不必全量重抓
    harvested = []
    if os.path.exists(args.harvest_cache):
        try:
            with open(args.harvest_cache, encoding="utf-8") as f:
                harvested = [h for h in (json.load(f) or []) if h.get("id") is not None]
            print("   复用抓取缓存 %d 条（--force-harvest 可强制重抓）" % len(harvested))
        except Exception:
            harvested = []
    cached_ids = {int(h["id"]) for h in harvested}
    todo = list(reb)
    # 补充登记的公告：按 id 去重后并入待抓队列
    for sn in supp_notices:
        nid = int(sn.get("id"))
        if any(int(x.get("id") or 0) == nid for x in todo):
            continue
        todo.append({"id": nid, "publishDate": sn.get("publishDate") or "",
                     "title": "[补充]%s" % (sn.get("reason") or "")})
    if args.force_harvest:
        cached_ids = set()
    missing = [n for n in todo
               if n.get("id") is None or int(n["id"]) not in cached_ids]
    print("   待抓 %d 条（缓存已有 %d 条跳过）" % (len(missing), len(todo) - len(missing)))
    for n in sorted(missing, key=lambda x: str(x.get("publishDate") or ""), reverse=True):
        h = harvest_notice(n, tmpdir)
        if h is None:
            continue
        if h.get("error"):
            print("   跳过 id=%s err=%s" % (h.get("id"), h["error"]))
            continue
        harvested.append(h)
        time.sleep(2.0)  # 礼貌限速
    try:
        with open(args.harvest_cache, "w", encoding="utf-8", newline="\n") as f:
            json.dump(harvested, f, ensure_ascii=False, indent=1)
        print("   抓取结果已缓存 → %s（共 %d 条）" % (args.harvest_cache, len(harvested)))
    except Exception:
        pass

    # 去重：同一生效日只留第一条（最新的那条通常带附件/结果）
    by_eff: Dict[str, Dict] = {}
    for h in harvested:
        by_eff.setdefault(h["eff"], h)
    items = sorted(by_eff.values(), key=lambda x: x["eff"], reverse=True)
    # 仅保留真正改变 沪深300/中证500 的公告（剔除纯备选名单/只动其它指数的）
    items = [it for it in items
             if (it["by_index"].get("000300") or it["by_index"].get("000905"))]
    # 补充登记的"直接变更"（公告原文抓不到，但变更本身经官方附件/历史快照核实）
    for ch in supp_changes:
        eff = str(ch.get("effective_date") or "")
        ic = str(ch.get("index_code") or "000905")
        adds = [str(c).zfill(6) for c in (ch.get("adds") or [])]
        removes = [str(c).zfill(6) for c in (ch.get("removes") or [])]
        if not eff or not (adds or removes):
            continue
        if any(it["eff"] == eff for it in items):
            print("   [警告] 补充变更 %s 与已有公告生效日重合，跳过" % eff)
            continue
        items.append({"id": None, "eff": eff,
                      "note": ch.get("evidence") or "补充登记",
                      "title": "[补充登记]%s %s +%s -%s"
                               % (eff, ic, ",".join(adds), ",".join(removes)),
                      "by_index": {ic: (adds, removes)}})
    items.sort(key=lambda x: x["eff"], reverse=True)
    print("[2] 参与回溯的调样 %d 次（含补充登记）：%s"
          % (len(items), ", ".join(x["eff"] for x in items)))

    # 2) 当前快照（akshare 沪深300 + 中证500）
    cur300, cur500 = set(), set()
    try:
        import akshare as ak
        for code in INDEX_CODES:
            df = ak.index_stock_cons_csindex(symbol=code)
            col = "成分券代码" if "成分券代码" in df.columns else df.columns[0]
            (cur300 if code == "000300" else cur500).update(
                _norm_code(c) for c in df[col].tolist())
    except Exception as e:  # noqa: BLE001
        print("[致命] 当前快照取数失败：%s" % e)
        return
    print("[3] 当前快照 沪深300=%d 中证500=%d" % (len(cur300), len(cur500)))

    # 3) 反向回溯
    # 当前段 = 最近一次调样之后（akshare 当前快照），生效日 = items[0].eff
    # 倒推第 i 次后得到的状态，生效日 = 下一次更早调样 items[i+1].eff
    # 最老一段（所有调样之前）生效日 = 最老调样日 - 1 天（地板，避免 as_of 错配）
    from datetime import date, timedelta
    hist: List[Tuple[str, set, set]] = []
    if items:
        running300, running500 = set(cur300), set(cur500)
        hist.append((items[0]["eff"], set(running300), set(running500)))
        for i, it in enumerate(items):  # items 降序
            bi = it["by_index"]
            a300, r300 = bi.get("000300", ([], []))
            a500, r500 = bi.get("000905", ([], []))
            running300 = (running300 - set(a300)) | set(r300)
            running500 = (running500 - set(a500)) | set(r500)
            if i + 1 < len(items):
                eff = items[i + 1]["eff"]
            else:
                try:
                    eff = (date.fromisoformat(it["eff"]) - timedelta(days=1)).isoformat()
                except Exception:
                    eff = it["eff"]
            hist.append((eff, set(running300), set(running500)))
    hist.sort(key=lambda x: x[0])

    snaps: List[Dict] = []
    for eff, s300, s500 in hist:
        union = sorted(s300 | s500)
        issues = []
        if len(s300) != 300:
            issues.append("沪深300=%d≠300" % len(s300))
        if len(s500) != 500:
            issues.append("中证500=%d≠500" % len(s500))
        snaps.append({
            "index_code": "csi300+500",
            "effective_date": eff,
            "source_notice": "官方调样公告回溯+akshare当前快照",
            "codes": union,
            "n": len(union), "n300": len(s300), "n500": len(s500),
            "ok": not issues, "issues": issues,
        })

    timeline = {"version": P.PIT_UNIVERSE_VERSION,
                "snapshots": snaps,
                "dates": [s["effective_date"] for s in snaps],
                "supplements": [
                    {"effective_date": it["eff"], "title": it["title"],
                     "evidence": it.get("note") or ""}
                    for it in items
                    if str(it.get("title") or "").startswith("[补充登记]")
                ]}
    print("[4] 生成快照 %d 段：" % len(snaps))
    for s in snaps:
        flag = "" if s["ok"] else "  ⚠" + ",".join(s["issues"])
        print("   %s  union=%d (300=%d,500=%d)%s"
              % (s["effective_date"], s["n"], s["n300"], s["n500"], flag))

    if args.no_persist:
        print("[5] --no-persist，未落盘")
        return
    out_path = os.path.join(ROOT, "data", "pit_universe.json")
    # ★ newline="\n"：Windows 文本模式默认会把 \n 写成 \r\n，
    #   本库文件统一 LF（ git diff 噪音 + 版本指纹无故变化的坑，别再踩）
    with open(out_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(timeline, f, ensure_ascii=False, indent=1)
    print("[5] 已落盘 %s" % out_path)

    tl = P.load_pit_timeline(out_path)
    print("[6] load_pit_timeline 校验：%d 段，最早=%s 最新=%s"
          % (len(tl["snapshots"]), tl["dates"][0], tl["dates"][-1]))


if __name__ == "__main__":
    main()
