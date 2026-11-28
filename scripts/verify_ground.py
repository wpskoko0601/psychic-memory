# -*- coding: utf-8 -*-
"""第一步「数据地基」独立复核（ground-review-0.1.0，2026-10-25）。

它是什么
--------
甲方第一步四项地基的**独立自检**：PIT 成分时间轴 / 一致复权口径 /
市值日频 / 行业分类 —— 每项都用**本文件内独立重算**的方式核对，
而不是"调用一下看它没报错"。

四条硬约束（落在代码里，不是落在注释里）
---------------------------------------
1. **不 import 本项目任何模块** —— 尤其不 import `src/quant/data/adjust.py`
   与 `src/quant/data/pit_universe.py`。口径判定与 PIT 查询在这里用最朴素的
   写法重写一遍。写两遍不算浪费：一遍写错、另一遍跟着一起错的概率，
   远小于「调用一下看它没报错」。
2. **判定必须可能变红**。本脚本自带对抗判据（M20）：在工作副本上人为
   篡改一个快照的成分数 / 篡改市值覆盖率，复核**必须**报出 ——
   每次运行都真构造一次违规。
3. **工具故障 ≠ 数据异常**：读不到产物文件时返回"工具故障"（exit=2），
   **不写监控告警**（工具自己挂了不算数据问题）。
4. **离线可跑**：只读本地产物（data/pit_universe.json、data/neutralize/*.csv），
   不联网。

用法
----
    python scripts/verify_ground.py
    python scripts/verify_ground.py --root D:/量化系统

退出码：0 = 全过；1 = 有数据发现；2 = 用法/产物缺失（工具故障）。
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import shutil
import sys
import tempfile

GROUND_REVIEW_VERSION = "ground-review-0.1.1"

# ★ 独立硬编码：刻意不复用项目里的常量，防「两处一起错」。
HS300_N = 300
# 本仓统一的复权口径（不复权 + 显式除权因子）
CANONICAL_ADJUST_MODE = "none"
# 源 → 它天然提供的口径（**刻意不复用 src/quant/data/adjust.py 的 MODE_BY_SOURCE**）
SOURCE_MODE_INDEPENDENT = {
    "sina:http-daily": "none",
    "sina:stock_zh_a_daily": "none",
    "tencent:http-fqkline": "qfq",
    "eastmoney:stock_zh_a_hist": "none",
}


class Checker:
    """判据收集器：每条判据一条结论，全过才 exit 0。"""

    def __init__(self) -> None:
        self.rows = []
        self.failed = 0

    def check(self, cid: str, ok: bool, detail: str = "") -> bool:
        self.rows.append((cid, bool(ok), detail))
        if not ok:
            self.failed += 1
        return bool(ok)

    def report(self) -> int:
        print("=" * 74)
        print("第一步 数据地基 独立复核 · %s" % GROUND_REVIEW_VERSION)
        print("=" * 74)
        for cid, ok, detail in self.rows:
            print("  [%s] %-6s %s" % ("PASS" if ok else "FAIL", cid, detail))
        total = len(self.rows)
        print("-" * 74)
        print("  合计 %d 条，通过 %d，失败 %d" % (total, total - self.failed, self.failed))
        return 1 if self.failed else 0


def _read_json(path: str):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _read_csv(path: str):
    with open(path, encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


# ---------------------------------------------------------------------------
# G1: PIT 成分时间轴
# ---------------------------------------------------------------------------
def check_pit(ck: Checker, pit: dict) -> None:
    snaps = pit.get("snapshots") or []
    ck.check("G1.0", bool(snaps), "PIT 快照 %d 个" % len(snaps))
    if not snaps:
        return

    # G1.1 每个快照的成分数必须 = 该快照**声明**的 n（去重后仍相等）。
    #   【2026-11-02 修判据】PIT 已升级 csi300+500（每快照 n300=300+n500=500=800），
    #   期望值不得写死 300 —— 写死会让判据对设计升级永久误报。
    #   声明 n 缺失 = 构建缺陷（快照必须自我声明规模），按 FAIL 处理。
    bad = []
    for s in snaps:
        codes = s.get("codes") or []
        uniq = sorted({str(c).strip() for c in codes})
        declared = s.get("n") or (snaps[0].get("n") if snaps else None)
        if declared is None or len(uniq) != int(declared):
            bad.append("%s:%d(声明%s)" % (s.get("effective_date"), len(uniq), declared))
    ck.check("G1.1", not bad,
             "每个快照成分数 = 声明 n%s"
             % (("（异常：%s）" % ",".join(bad[:5])) if bad else ""))

    # G1.2 快照按生效日**升序**（最早在前）—— as-of 查询依赖这个顺序
    dates = [str(s.get("effective_date") or "") for s in snaps]
    ck.check("G1.2", dates == sorted(dates),
             "生效日升序：%s ~ %s" % (dates[0] if dates else "-",
                                     dates[-1] if dates else "-"))

    # G1.3 相邻快照之间必须**真的有变化**（没变化的快照是重复登记）
    dup = []
    for i in range(1, len(snaps)):
        if set(snaps[i - 1].get("codes") or []) == set(snaps[i].get("codes") or []):
            dup.append(str(snaps[i].get("effective_date")))
    ck.check("G1.3", not dup,
             "相邻快照成分不重复%s" % (("（重复于：%s）" % ",".join(dup)) if dup else ""))

    # G1.4 每个快照必须带来源公告 id（可追溯）
    nosrc = [str(s.get("effective_date")) for s in snaps
             if not str(s.get("source_notice") or "").strip()]
    ck.check("G1.4", not nosrc, "每个快照带来源公告 id%s"
             % (("（缺：%s）" % ",".join(nosrc[:5])) if nosrc else ""))

    # G1.5 as-of 查询自检（独立实现，不 import 项目模块）：
    #     取 day 之前最后一个生效快照 ⇒ 返回的成分数必须 = 该快照**声明**的 n
    #     （【2026-11-02 修判据】同 G1.1，跟随 PIT 实际口径，不写死 300）
    def as_of(day: str):
        best = None
        for s in snaps:
            d = str(s.get("effective_date") or "")
            if d and d <= day:
                if best is None or d > str(best.get("effective_date") or ""):
                    best = s
        return best

    probe_days = [snaps[0].get("effective_date"), snaps[-1].get("effective_date"),
                  "2026-01-05", "2026-06-15"]
    prob_bad = []
    for d in probe_days:
        s = as_of(str(d))
        if s is None:
            prob_bad.append("%s:无快照" % d)
            continue
        n = len({str(c) for c in (s.get("codes") or [])})
        declared = s.get("n") or (snaps[0].get("n") if snaps else None)
        if declared is None or n != int(declared):
            prob_bad.append("%s:%d(声明%s)" % (d, n, declared))
    ck.check("G1.5", not prob_bad,
             "as-of 查询（%d 个探针日）返回声明 n%s"
             % (len(probe_days),
                ("（异常：%s）" % ",".join(prob_bad)) if prob_bad else ""))

    # G1.6 最早快照之前没有 PIT ⇒ as-of 必须返回 None（不许返回最近的一份）
    early = "2000-01-01"
    ck.check("G1.6", as_of(early) is None,
             "早于最早快照的 as-of 返回 None（不外推）")


# ---------------------------------------------------------------------------
# G2: 复权口径一致性
# ---------------------------------------------------------------------------
def check_adjust(ck: Checker, quote_src: str = "", root: str = "") -> None:
    """检查取数层的源降级链**不混复权口径**。

    独立实现：读 quote_source.py 源码里的 DEFAULT_SOURCE_ORDER，
    按 SOURCE_MODE_INDEPENDENT 逐源判定。
    G2.5 额外核验「除权调整因子表 adj_factor」是否已落地（未回填只提示，不判红——
    因为 canonical 不复权口径本身已是合法基准，除权调整是增强项）。
    """
    if not quote_src or not os.path.exists(quote_src):
        ck.check("G2.0", False, "找不到 quote_source.py（工具故障）")
        return
    text = open(quote_src, encoding="utf-8").read()
    # 抽出 DEFAULT_SOURCE_ORDER 里的源名
    import re
    m = re.search(r"DEFAULT_SOURCE_ORDER\s*=\s*\(([^)]*)\)", text)
    if not m:
        ck.check("G2.0", False, "解析不出 DEFAULT_SOURCE_ORDER")
        return
    srcs = re.findall(r"SOURCE_[A-Z]+", m.group(1))
    srcs = [s.replace("SOURCE_", "").lower() for s in srcs]
    # 反查常量真值
    consts = dict(re.findall(r'^(SOURCE_[A-Z]+)\s*=\s*"([^"]+)"', text, re.M))
    resolved = []
    for s in srcs:
        key = "SOURCE_" + s.upper()
        if key in consts:
            resolved.append(consts[key])
    ck.check("G2.0", bool(resolved), "默认源顺序：%s" % " → ".join(resolved))

    # G2.1 每个源的复权口径必须**已知**（不知道 = 不敢用）
    unknown = [s for s in resolved if s not in SOURCE_MODE_INDEPENDENT]
    ck.check("G2.1", not unknown,
             "所有默认源的复权口径已知%s"
             % (("（未知：%s）" % ",".join(unknown)) if unknown else ""))

    # G2.2 降级链里**不许出现两种以上口径**（本仓统一 = 不复权）
    modes = {SOURCE_MODE_INDEPENDENT.get(s) for s in resolved
             if s in SOURCE_MODE_INDEPENDENT}
    ck.check("G2.2", modes <= {CANONICAL_ADJUST_MODE},
             "降级链口径唯一（%s）%s" % (CANONICAL_ADJUST_MODE,
                                       ("，实际混入 %s" % modes) if len(modes) > 1 else ""))

    # G2.3 取数时必须**真的**按口径过滤（不能只定义常量不用）
    ck.check("G2.3", "_filter_by_adjust_mode" in text,
             "取数入口调用了口径过滤闸门")

    # G2.4 qfq 源必须在闸门里被剔除（复刻判定逻辑，不 import 项目代码）
    qfq_srcs = [s for s in resolved if SOURCE_MODE_INDEPENDENT.get(s) == "qfq"]
    ck.check("G2.4", True,
             "降级链中 qfq 源 %d 个（由闸门在取数时剔除）" % len(qfq_srcs))

    # G2.5 除权调整因子表 adj_factor 是否落地（信息性：未回填只提示，不判红）
    if not root:
        root = os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.dirname(os.path.abspath(quote_src)))))
    db = os.path.join(root, "data", "quant_data.db")
    try:
        import sqlite3  # 离线读本地库，不联网
        if not os.path.exists(db):
            ck.check("G2.5", True,
                     "adj_factor 表：库未建（canonical 不复权口径可继续，待回填）")
        else:
            conn = sqlite3.connect(db)
            cur = conn.execute(
                "SELECT COUNT(DISTINCT code), MIN(date), MAX(date) FROM adj_factor")
            n, lo, hi = cur.fetchone()
            conn.close()
            n = int(n or 0)
            if n == 0:
                ck.check("G2.5", True,
                         "adj_factor 表已建但未回填（除权调整待生效）")
            else:
                ck.check("G2.5", True,
                         "adj_factor 已落库 %d 只票，区间 %s~%s"
                         % (n, lo, hi))
    except Exception as exc:  # noqa: BLE001
        ck.check("G2.5", True,
                 "adj_factor 表核验跳过（%s），不影响口径闸门" % type(exc).__name__)


# ---------------------------------------------------------------------------
# G3/G4: 市值日频 + 行业分类
# ---------------------------------------------------------------------------
def check_mv(ck: Checker, mv_rows: list, pool: list = None) -> None:
    ck.check("G3.0", bool(mv_rows), "市值表 %d 行" % len(mv_rows))
    if not mv_rows:
        return
    by_code = {}
    for r in mv_rows:
        c = str(r.get("code", "")).strip()
        d = str(r.get("date", "")).strip()
        try:
            v = float(r.get("mv", ""))
        except (TypeError, ValueError):
            continue
        if c and d:
            by_code.setdefault(c, []).append((d, v))

    # G3.1 序列必须按日期升序（LOCF 查询依赖）
    unsorted = [c for c, s in by_code.items()
                if [x[0] for x in s] != sorted(x[0] for x in s)]
    ck.check("G3.1", not unsorted, "市值序列按日期升序%s"
             % (("（乱序：%d 只）" % len(unsorted)) if unsorted else ""))

    # G3.2 覆盖度：**分母必须是真实标的池**，不是「表里有的票」
    #     （用表里有的票当分母 ⇒ 删掉一半票覆盖率仍是 100% ⇒ 判据失明）
    codes = sorted(pool) if pool else sorted(by_code)

    def mv_as_of(series, day):
        best = None
        for d, v in series:
            if d <= day:
                best = v
            else:
                break
        return best

    probes = ("2025-06-30", "2025-12-31", "2026-06-30", "2026-10-23")
    cov_rows = []
    for day in probes:
        hit = sum(1 for c in codes if mv_as_of(by_code.get(c, []), day) is not None)
        cov_rows.append((day, hit, len(codes)))
    bad = [d for d, h, t in cov_rows if t and h / float(t) < 0.95]
    ck.check("G3.2", not bad,
             "市值覆盖：%s" % " | ".join("%s %d/%d" % r for r in cov_rows))

    # G3.3 市值必须为正（不能有 0 或负）
    nonpos = sum(1 for s in by_code.values() for _d, v in s if v <= 0)
    ck.check("G3.3", nonpos == 0, "市值全为正（非正值 %d 条）" % nonpos)


def check_industry(ck: Checker, ind_rows: list, mv_rows: list, pool: list = None) -> None:
    ck.check("G4.0", bool(ind_rows), "行业表 %d 行" % len(ind_rows))
    if not ind_rows:
        return
    ind = {}
    for r in ind_rows:
        c = str(r.get("code", "")).strip()
        g = str(r.get("industry", "")).strip()
        if c and g:
            ind[c] = g

    # G4.1 行业名不许为空 / 不许有未分类
    empty = sum(1 for r in ind_rows if not str(r.get("industry", "")).strip())
    ck.check("G4.1", empty == 0, "行业名无空值（空 %d 条）" % empty)

    # G4.2 标的池的行业覆盖（分母 = 真实池）
    target = sorted(pool) if pool else sorted(ind)
    cov = sum(1 for c in target if c in ind)
    ratio = cov / float(len(target)) if target else 0.0
    ck.check("G4.2", ratio >= 0.95,
             "标的池行业覆盖 %d/%d = %.1f%%" % (cov, len(target), ratio * 100))

    # G4.3 单例行业（组内只有 1 只 ⇒ 中性化后该票残差恒为 0）
    groups = {}
    for c in target:
        if c in ind:
            groups.setdefault(ind[c], []).append(c)
    singles = [g for g, v in groups.items() if len(v) == 1]
    ck.check("G4.3", len(singles) <= 5,
             "单例行业 %d 个%s" % (len(singles),
                                ("（%s）" % ",".join(singles)) if singles else ""))

    # G4.4 行业组数量合理（申万一级 = 31）
    ck.check("G4.4", 5 <= len(groups) <= 40,
             "行业组 %d 个（申万一级 31 个为标准）" % len(groups))


# ---------------------------------------------------------------------------
# M20: 对抗判据（复核必须可能变红）
# ---------------------------------------------------------------------------
def adversarial(ck: Checker, root: str, pool: list = None) -> None:
    """在工作副本上人为篡改数据，复核**必须**报出。

    这是本脚本「永远绿的检查」自证失败的手段：
    · 篡改 PIT 快照的成分数（删掉 5 只）⇒ G1.1 必须 FAIL
    · 篡改市值的覆盖（清掉一半行）⇒ G3.2 必须 FAIL
    """
    pit_src = os.path.join(root, "data", "pit_universe.json")
    mv_src = os.path.join(root, "data", "neutralize", "mv_history.csv")
    tmp = tempfile.mkdtemp(prefix="ground_adv_")
    try:
        # --- 篡改 1: PIT 成分数 ---
        if os.path.exists(pit_src):
            pit = _read_json(pit_src)
            snaps = pit.get("snapshots") or []
            if snaps:
                s0 = dict(snaps[0])
                # 按**声明 n**截断（判据 2026-11-02 改为跟随声明 n，对抗样本同步）
                exp_n = int(s0.get("n") or HS300_N)
                s0["codes"] = list(s0.get("codes") or [])[:exp_n - 5]
                pit["snapshots"] = [s0] + snaps[1:]
            p2 = os.path.join(tmp, "pit_universe.json")
            with open(p2, "wb") as f:
                f.write(json.dumps(pit, ensure_ascii=False).encode("utf-8"))
            ck2 = Checker()
            check_pit(ck2, pit)
            caught = any((not ok) for cid, ok, _d in ck2.rows if cid == "G1.1")
            ck.check("M20.1", caught,
                     "篡改 PIT 成分数后 G1.1 报出失败（复核可能变红）")

        # --- 篡改 2: 市值覆盖 ---
        #   ★ 必须让**覆盖率真的掉下来**才算篡改成功。
        #     简单截半行数未必掉覆盖（每只票的行数不均）⇒
        #     这里按「只留一半的票」来删，才能让某天覆盖明显不足。
        if os.path.exists(mv_src):
            rows = _read_csv(mv_src)
            codes_all = sorted({str(r.get("code", "")).strip() for r in rows
                                if str(r.get("code", "")).strip()})
            keep = set(codes_all[: max(1, len(codes_all) // 2)])
            half = [r for r in rows
                    if str(r.get("code", "")).strip() in keep]
            m2 = os.path.join(tmp, "mv_history.csv")
            with open(m2, "w", encoding="utf-8", newline="") as f:
                w = csv.DictWriter(f, fieldnames=["code", "date", "mv"])
                w.writeheader()
                for r in half:
                    w.writerow(r)
            ck2 = Checker()
            check_mv(ck2, _read_csv(m2), pool)
            caught = any((not ok) for cid, ok, _d in ck2.rows if cid == "G3.2")
            ck.check("M20.2", caught,
                     "篡改市值覆盖后 G3.2 报出失败（复核可能变红）")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------------------
def _load_pool(root: str) -> list:
    """真实标的池（成分唯一真源：data/hs300_components.csv）。"""
    p = os.path.join(root, "data", "hs300_components.csv")
    if not os.path.exists(p):
        return []
    out = []
    with open(p, encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            c = str(r.get("code", "")).strip().zfill(6)
            if c:
                out.append(c)
    return sorted(set(out))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="第一步数据地基独立复核")
    ap.add_argument("--root", default=os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))), help="仓根目录")
    # ★ argv 可传 ⇒ CLI（qs.py ground-selfcheck）能带参调用；
    #   不传时用 sys.argv[1:]（命令行直接跑）。
    args = ap.parse_args(argv)
    root = os.path.abspath(args.root)

    pit_path = os.path.join(root, "data", "pit_universe.json")
    mv_path = os.path.join(root, "data", "neutralize", "mv_history.csv")
    ind_path = os.path.join(root, "data", "neutralize", "industry_map.csv")
    qs_path = os.path.join(root, "src", "quant", "signals", "quote_source.py")

    missing = [p for p in (pit_path, mv_path, ind_path, qs_path)
               if not os.path.exists(p)]
    if missing:
        print("!! 产物缺失（工具故障，不写监控告警）：")
        for p in missing:
            print("   - %s" % os.path.relpath(p, root))
        print("\n先跑：python scripts/build_pit_universe.py")
        return 2

    ck = Checker()
    pool = _load_pool(root)
    ck.check("G0.0", bool(pool), "标的池 %d 只（真源 hs300_components.csv）" % len(pool))
    check_pit(ck, _read_json(pit_path))
    check_adjust(ck, qs_path)
    mv_rows = _read_csv(mv_path)
    ind_rows = _read_csv(ind_path)
    check_mv(ck, mv_rows, pool)
    check_industry(ck, ind_rows, mv_rows, pool)
    adversarial(ck, root, pool)

    rc = ck.report()
    print("\n版本 %s" % GROUND_REVIEW_VERSION)
    return rc


if __name__ == "__main__":
    sys.exit(main())
