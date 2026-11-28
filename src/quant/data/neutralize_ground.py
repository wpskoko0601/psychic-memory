# -*- coding: utf-8 -*-
"""横截面中性化的数据地基（ground-0.1.0，2026-10-25 甲方第一步第 3/4 项）。

【甲方原话】
「3. 市值日频（akshare stock_a_indicator_lg 的 total_mv 有）——行业/市值中性化
    不是"无数据"，是"没做"；
 4. 行业分类（申万/东财，当前分类近似即可）。」

【事实核对（2026-10-25 实测）】
· akshare 1.19.1 **没有** `stock_a_indicator_lg`（那是同花顺 iFinD 的接口名，
  akshare 里不存在）。akshare 里能拿到**日频总市值历史**的是
  `ak.stock_zh_valuation_baidu(symbol, indicator="总市值", period="全部")`
  —— 实测 600519 返回 613 档（2001-09-05 ~ 2026-10-24），单位亿元。
  ⇒ 本模块用它。
· 行业：东财被本机掐（ProxyError），申万通。`ak.sw_index_third_cons(symbol=...)`
  传**一级行业代码**（801010.SI 等）能返回该一级下的**全部**成分，
  且带三列现成数据：**申万1级 / 纳入时间 / 市值**。
  ⇒ 用申万一级做行业分类（甲方说"当前分类近似即可"）。

【数据形态铁律】
1. **行业**：code → 行业名（一级）。带 `in_date`（该票进入本行业的日期）。
   行业归属会变（公司可能被划到别的一级），但本仓口径 = **当前分类**（近似，
   甲方认可）⇒ in_date 只留档，不做历史切换。
2. **市值**：code → [(date, total_mv)]，**日频档位**（百度源本身给的是
   "档"，实测一年约 24 档 ⇒ 不是严格日频，是稀疏档）。
   **关键**：稀疏档必须**按目标日插值/前向填充**，否则中性化用不上
   （取不到当日的票会被丢掉，横截面样本从 250 掉到几十）。
   插值口径写死：**向前取最近一档（last observation carried forward, LOCF）**
   —— 市值是慢变量，LOCF 比线性插值更保守（不会造出没发生过的中间市值）。
3. **单位统一亿元**（百度源原生单位）。
4. 取不到的票**如实报缺失**，不拿别的票的市值顶替。

【离线可测】
本模块只做「取数 → 缓存 CSV → 读取 + 插值」的编排；
插值/LOCF 逻辑放在纯函数 `mv_as_of` 里，可被离线自检复算。
"""
from __future__ import annotations

import csv
import io
import json
import math
import os
import time
from typing import Dict, List, Optional, Sequence, Tuple

# ★ 仓根 = parents[3]（src/quant/data/x.py → data→quant→src→仓根）。
#   写成 dirname 三次会落到 <仓根>/src ⇒ 数据写错目录（踩过一次）。
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))))
NEU_DIR = os.path.join(ROOT, "data", "neutralize")
INDUSTRY_CSV = os.path.join(NEU_DIR, "industry_map.csv")
MV_CSV = os.path.join(NEU_DIR, "mv_history.csv")
OUT_JSON = os.path.join(ROOT, "data", "neutralize_ground.json")

GROUND_VERSION = "ground-0.1.0"

# 申万一级行业代码 → 名称（akshare 的 sw_index_first_info 会被限流，
# 这里内置一份固定清单：申万一级共 31 个，代码与名称是稳定元数据，
# 不是行情数据，内置不违反「不手抄行情」的红线）。
SW_LEVEL1 = [
    ("801010.SI", "农林牧渔"), ("801030.SI", "基础化工"), ("801040.SI", "钢铁"),
    ("801050.SI", "有色金属"), ("801080.SI", "电子"), ("801110.SI", "家用电器"),
    ("801120.SI", "食品饮料"), ("801130.SI", "纺织服饰"), ("801140.SI", "轻工制造"),
    ("801150.SI", "医药生物"), ("801160.SI", "公用事业"), ("801170.SI", "交通运输"),
    ("801180.SI", "房地产"), ("801200.SI", "商贸零售"), ("801210.SI", "社会服务"),
    ("801230.SI", "综合"), ("801710.SI", "建筑材料"), ("801720.SI", "建筑装饰"),
    ("801730.SI", "电力设备"), ("801740.SI", "国防军工"), ("801750.SI", "计算机"),
    ("801760.SI", "传媒"), ("801770.SI", "通信"), ("801780.SI", "银行"),
    ("801790.SI", "非银金融"), ("801880.SI", "汽车"), ("801890.SI", "机械设备"),
    ("801950.SI", "煤炭"), ("801960.SI", "石油石化"), ("801970.SI", "环保"),
    ("801980.SI", "美容护理"),
]

# ★ 取源选择（2026-10-25 实测的硬结论，写死不许随手换）：
#   ak.index_component_sw(symbol="801010")     → 通，31/31 全过，5220 只，43 秒
#   ak.sw_index_third_cons(symbol="801010.SI") → **不稳**：大量 ValueError
#       ('No tables found')，31 个一级里 20 个彻底失败（限流/结构变更）
# ⇒ 行业成分一律走 index_component_sw。
#   ★ 注意 index_component_sw 传的是**不带 .SI 后缀**的 6 位代码。
SW_LEVEL1_CODES = [c.split(".")[0] for c, _ in SW_LEVEL1]
SW_LEVEL1_NAME = {c.split(".")[0]: n for c, n in SW_LEVEL1}


# ---------------------------------------------------------------- 纯函数区 --
def mv_as_of(series: Sequence[Tuple[str, float]], day: str) -> Optional[float]:
    """取某只票在 day 的市值（LOCF：向前取最近一档）。

    series：[(date_str, mv), ...]，**必须按日期升序**。
    day 早于最早一档 ⇒ None（如实报缺失，不外推）。
    """
    best = None
    for d, v in series:
        if d <= day:
            best = v
        else:
            break
    return best


def mv_coverage(series_by_code: Dict[str, Sequence[Tuple[str, float]]],
                codes: Sequence[str], day: str) -> Dict[str, object]:
    """统计某日市值覆盖率（给中性化用之前先看覆盖够不够）。"""
    hit, miss = [], []
    for c in codes:
        v = mv_as_of(series_by_code.get(c, []), day)
        (hit if v is not None else miss).append(c)
    n = len(codes)
    return {
        "day": day,
        "total": n,
        "covered": len(hit),
        "missing": len(miss),
        "coverage": (len(hit) / float(n)) if n else 0.0,
        "missing_sample": miss[:20],
    }


def industry_coverage(ind_map: Dict[str, str], codes: Sequence[str]) -> Dict[str, object]:
    """行业覆盖率 + 组内样本数（单例行业要单独标，中性化后恒为 0）。"""
    groups: Dict[str, int] = {}
    miss = []
    for c in codes:
        g = ind_map.get(c)
        if g is None:
            miss.append(c)
        else:
            groups[g] = groups.get(g, 0) + 1
    n = len(codes)
    singletons = sorted([g for g, k in groups.items() if k == 1])
    return {
        "total": n,
        "covered": n - len(miss),
        "missing": len(miss),
        "coverage": ((n - len(miss)) / float(n)) if n else 0.0,
        "group_count": len(groups),
        "singleton_groups": singletons,
        "missing_sample": miss[:20],
    }


# ---------------------------------------------------------------- 取数区 --
def _ak():
    import akshare as ak
    return ak


def fetch_industry_map(refresh: bool = False, sleep: float = 1.2,
                       retries: int = 3) -> Dict[str, str]:
    """取申万一级行业归属：code → 行业名。

    源：ak.index_component_sw(symbol="801010")（**6 位不带 .SI**）——
    实测 31/31 全过、5220 只、43 秒，返回列含「证券代码 / 计入日期」。
    ★ 不用 sw_index_third_cons：那个接口 31 个一级里 20 个彻底失败。
    接口仍可能限流 ⇒ 重试 + 退避。
    """
    cache: Dict[str, str] = {}
    if not refresh and os.path.exists(INDUSTRY_CSV):
        with open(INDUSTRY_CSV, encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                g = str(row.get("industry", "")).strip()
                if c and g:
                    cache[c] = g
        print("行业表缓存 %d 只（%s）" % (len(cache), os.path.relpath(INDUSTRY_CSV, ROOT)))
        if cache:
            return cache

    ak = _ak()
    out: Dict[str, str] = {}
    in_dates: Dict[str, str] = {}
    ok_codes = 0
    for code in SW_LEVEL1_CODES:
        name = SW_LEVEL1_NAME[code]
        got = False
        for attempt in range(retries):
            try:
                df = ak.index_component_sw(symbol=code)
                for _, row in df.iterrows():
                    raw = str(row.get("证券代码", "")).strip()
                    c6 = raw.split(".")[0].zfill(6)
                    if c6 and c6.isdigit():
                        out[c6] = name
                        in_dates[c6] = str(row.get("计入日期", "") or "").strip()
                got = True
                break
            except Exception as exc:                        # noqa: BLE001
                wait = 4.0 * (attempt + 1)
                print("  行业 %s 第%d次失败（%s），%.0fs 后重试"
                      % (code, attempt + 1, repr(exc)[:60], wait))
                time.sleep(wait)
        if got:
            ok_codes += 1
        else:
            print("  !! 行业 %s 彻底失败（跳过）" % code)
        time.sleep(sleep)

    os.makedirs(NEU_DIR, exist_ok=True)
    # ★ 仓内红线：Python 写文件必须 open(p,'wb')（文本模式在 Windows 会 CRLF，
    #   造成整文件假 diff）。csv 要写 str ⇒ 用 io.TextIOWrapper 包成二进制流。
    #   ★ detach() 必须在 with 块**之外**调用：with 退出时 TextIOWrapper 会自己
    #   close 底层 buffer，若已在块内 detach 就会报「underlying buffer detached」。
    with open(INDUSTRY_CSV, "wb") as fb:
        ft = io.TextIOWrapper(fb, encoding="utf-8", newline="")
        w = csv.writer(ft)
        w.writerow(["code", "industry", "in_date", "fetched_at"])
        ts = time.strftime("%Y-%m-%dT%H:%M:%S")
        for c6 in sorted(out):
            w.writerow([c6, out[c6], in_dates.get(c6, ""), ts])
        ft.flush()
        ft.detach()
    print("行业表：%d 只 / %d 个一级行业成功 → %s"
          % (len(out), ok_codes, os.path.relpath(INDUSTRY_CSV, ROOT)))
    return out


def fetch_mv_history(codes: Sequence[str], refresh: bool = False,
                     sleep: float = 0.6, retries: int = 3) -> Dict[str, List[Tuple[str, float]]]:
    """取总市值历史：code → [(date, mv_亿元), ...]。

    源：ak.stock_zh_valuation_baidu(symbol=code, indicator="总市值", period="全部")。
    缓存是「全量历史」，已有则增量补缺票（refresh=False 时只补缺的）。
    """
    series: Dict[str, List[Tuple[str, float]]] = {}
    if os.path.exists(MV_CSV):
        with open(MV_CSV, encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                d = str(row.get("date", "")).strip()
                try:
                    v = float(row.get("mv", ""))
                except (TypeError, ValueError):
                    continue
                if c and d:
                    series.setdefault(c, []).append((d, v))
        for c in series:
            series[c].sort(key=lambda kv: kv[0])
        print("市值缓存 %d 只（%s）" % (len(series), os.path.relpath(MV_CSV, ROOT)))

    missing = [c for c in codes if c not in series]
    if refresh:
        missing = list(codes)
    if not missing:
        return series

    ak = _ak()
    ok = 0
    for c in missing:
        for attempt in range(retries):
            try:
                df = ak.stock_zh_valuation_baidu(symbol=c, indicator="总市值",
                                                 period="全部")
                pts: List[Tuple[str, float]] = []
                for _, row in df.iterrows():
                    d = str(row.get("date", "")).strip()[:10]
                    try:
                        v = float(row.get("value", ""))
                    except (TypeError, ValueError):
                        continue
                    if d and v == v and v > 0:
                        pts.append((d, v))
                pts.sort(key=lambda kv: kv[0])
                if pts:
                    series[c] = pts
                    ok += 1
                break
            except Exception as exc:                        # noqa: BLE001
                wait = 4.0 * (attempt + 1)
                print("  市值 %s 第%d次失败（%s），%.0fs 后重试"
                      % (c, attempt + 1, repr(exc)[:60], wait))
                time.sleep(wait)
        time.sleep(sleep)

    os.makedirs(NEU_DIR, exist_ok=True)
    # ★ 同上：wb + TextIOWrapper（避开 CRLF 假 diff）；detach 在 with 块外
    with open(MV_CSV, "wb") as fb:
        ft = io.TextIOWrapper(fb, encoding="utf-8", newline="")
        w = csv.writer(ft)
        w.writerow(["code", "date", "mv"])
        for c in sorted(series):
            for d, v in series[c]:
                w.writerow([c, d, v])
        ft.flush()
        ft.detach()
    print("市值：新取 %d 只，累计 %d 只 → %s"
          % (ok, len(series), os.path.relpath(MV_CSV, ROOT)))
    return series
